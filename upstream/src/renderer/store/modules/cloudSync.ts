import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';

import { BUILTIN_QUICK_SYNC_CONFIG, hasBuiltinQuickSync } from '@/config/quickSyncConfig';
import { registerFavoriteAutoSyncHandler, useFavoriteStore } from '@/store/modules/favorite';
import { useListeningStatsStore } from '@/store/modules/listeningStats';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlayHistoryStore } from '@/store/modules/playHistory';
import { useSettingsStore } from '@/store/modules/settings';
import {
  hasNativeSecretStore,
  invokeAndroidAsync,
  isAndroid,
  nativeSecureGetSecret,
  nativeSecureGetSecretAsync,
  nativeSecureRemoveSecret,
  nativeSecureRemoveSecretAsync,
  nativeSecureSetSecret,
  nativeSecureSetSecretAsync
} from '@/utils/androidBridge';
import {
  type AsyncSecretStoreAdapter,
  clearPendingMigrationState,
  clearPendingMigrationStateAsync,
  hydrateAndMigrateCloudSyncConfig,
  hydratePendingMigrationState,
  hydratePendingMigrationStateAsync,
  type PendingMigrationMeta,
  persistCloudSyncConfigSecurely,
  persistPendingMigrationCodeAsync,
  persistSwitchedSyncCodeAsync,
  SECRET_KEY_QUICK_SYNC_CODE
} from '@/utils/cloudSyncSecrets';
import {
  type CloudSyncSnapshot,
  collectSyncApplyDeletionKeys,
  computeSyncApplyDiff,
  computeSyncConflictDiff,
  computeSyncMergePreview,
  computeSyncSnapshotDigest,
  detectSyncConflict,
  evaluateDeletionConfirmation,
  filterSnapshotBySyncCategories,
  formatSyncChangeSummary,
  type LocalBackupReason,
  type LocalSyncBackupRecord,
  pruneBackupSnapshots,
  reconcilePostUploadSnapshot,
  resolvePendingDeletionModalOpen,
  resolvePreferencesUpdatedAt,
  smartMergeCloudSnapshots,
  type SyncApplyDiff,
  type SyncConflictDiffPreview,
  type SyncCustomPlaylist,
  type SyncMergePreview
} from '@/utils/cloudSyncMerge';
import {
  evaluateNativeSyncHostCheck,
  isTrustedGithubGistRawUrl,
  parseRemoteSyncJsonSnapshotResponse,
  validateSyncHttpsServerUrl
} from '@/utils/cloudSyncTransportGuards';
import { compactStoredTrackRecord } from '@/utils/storageQuota';
import { haveSyncablePreferencesChanged, SYNCABLE_PREF_KEYS } from '@/utils/syncPreferences';
import {
  createMigratedSyncMarker,
  decryptSyncPayload,
  deriveLegacySyncId,
  deriveSyncId,
  encryptSyncPayload,
  encryptSyncPayloadV2,
  generateFriendlySyncCode,
  isMigratedSyncMarker,
  normalizeSyncCode,
  validateSyncCode
} from '@/utils/syncCrypto';
import {
  filterItemTimestampsToSnapshot,
  getMaxTombstoneTimestamp,
  type KeptItemDescriptor,
  syncTombstoneStore,
  type SyncItemTimestamps,
  type SyncTombstones
} from '@/utils/syncTombstones';
import {
  buildMigratedMarkerStopOutcome,
  executeQuickSyncWithOptimisticRetry,
  resolvePendingMigrationOwnership,
  runCrashSafeQuickSyncMigration,
  shouldClearPendingMigrationAfterRestore
} from '@/utils/quickSyncTransport';
import {
  type ClassifiedSyncError,
  classifyCloudSyncError,
  type CloudSyncErrorCategory,
  INITIAL_SYNC_FAILURE_STATE,
  redactSyncSecrets,
  reduceSyncFailureState,
  type SyncFailureEvent,
  type SyncFailureState
} from '@/utils/cloudSyncErrors';

export type { ClassifiedSyncError, CloudSyncErrorCategory, CloudSyncSnapshot };
export type SyncProvider = 'quick' | 'webdav' | 'github';
export type ConflictResolutionStrategy = 'smart-merge' | 'use-remote' | 'overwrite-remote';

export type CloudSyncToastSink = (
  message: string,
  iconName?: string,
  durationMs?: number
) => void;

let pendingSecretWarning = false;
const warnSecretPersistence = () => {
  pendingSecretWarning = !registeredCloudSyncToastSink;
  registeredCloudSyncToastSink?.('同步凭据未能保存到系统安全存储，请在退出前备份口令');
};

let registeredCloudSyncToastSink: CloudSyncToastSink | null = null;

export function registerCloudSyncToastSink(sink: CloudSyncToastSink | null): void {
  registeredCloudSyncToastSink = sink;
  if (sink && pendingSecretWarning) warnSecretPersistence();
}

export interface CloudSyncConfig {
  provider: SyncProvider;
  customDeviceName: string;
  autoSyncOnLaunch: boolean;
  autoSyncOnPlay: boolean;
  syncHistory: boolean;
  syncFavorites: boolean;
  syncListeningStats: boolean;
  quick: {
    syncCode: string;
    customSupabaseUrl: string;
    customSupabaseAnonKey: string;
  };
  webdav: {
    serverUrl: string;
    username: string;
    password: string;
    folderPath: string;
    fileName: string;
  };
  github: {
    token: string;
    gistId: string;
  };
}

export interface PendingSyncConflict {
  provider: SyncProvider;
  localSnapshot: CloudSyncSnapshot;
  remoteSnapshot: CloudSyncSnapshot;
  remoteUpdatedAt: number;
  reason: string;
  localSummary: {
    revision: number;
    updatedAt: number;
    deviceName: string;
    songsCount: number;
    favoritesCount: number;
    playlistsCount: number;
  };
  remoteSummary: {
    revision: number;
    updatedAt: number;
    deviceName: string;
    songsCount: number;
    favoritesCount: number;
    playlistsCount: number;
  };
  diffPreview: SyncConflictDiffPreview;
}

export interface PendingRemoteDeletion {
  provider: SyncProvider;
  action?: 'sync' | 'migrate';
  strategy?: ConflictResolutionStrategy;
  localSnapshot: CloudSyncSnapshot;
  remoteSnapshot: CloudSyncSnapshot;
  targetSnapshot: CloudSyncSnapshot;
  remoteUpdatedAt: number;
  diff: SyncApplyDiff;
  modalOpen: boolean;
  remoteDeviceName: string;
  maxRemoteTombstoneTs: number;
}

export interface CloudSyncResult {
  ok: boolean;
  message: string;
  conflict?: boolean;
  busy?: boolean;
  waitingForNetwork?: boolean;
  previewPending?: boolean;
  pendingDeletionConfirm?: boolean;
  pendingMigrationMismatch?: boolean;
  pendingHostConfirm?: boolean;
  needsPassphrase?: boolean;
  needsEmptyCloudConfirm?: boolean;
  needsWebCodeBackupConfirm?: boolean;
  migratedOldCode?: boolean;
  migrated?: boolean;
  recoveredFromMarker?: boolean;
  localApplyFailed?: boolean;
  pendingMigrationCode?: string;
  serverSchemaOutdated?: boolean;
  errorInfo?: ClassifiedSyncError;
  syncCode?: string;
  songsCount?: number;
  favoritesCount?: number;
  totalSeconds?: number;
  addedCount?: number;
  deletedCount?: number;
  changeSummary?: string;
  undoBackupId?: string;
  historyTrimmed?: {
    originalCount: number;
    keptCount: number;
    droppedCount: number;
  };
}

export interface PendingSyncPreview {
  provider: SyncProvider;
  hasConflict: boolean;
  conflictReason: string;
  localSnapshot: CloudSyncSnapshot;
  remoteSnapshot: CloudSyncSnapshot | null;
  remoteUpdatedAt: number;
  localSummary: {
    revision: number;
    updatedAt: number;
    deviceName: string;
    songsCount: number;
    favoritesCount: number;
    playlistsCount: number;
  };
  remoteSummary: {
    revision: number;
    updatedAt: number;
    deviceName: string;
    songsCount: number;
    favoritesCount: number;
    playlistsCount: number;
  };
  preview: SyncMergePreview;
  diffPreview: SyncConflictDiffPreview;
}

const CONFIG_STORAGE_KEY = 'xiaopang_cloud_sync_config_v1';
const META_STORAGE_KEY = 'xiaopang_cloud_sync_meta_v1';
const PENDING_MIGRATION_META_KEY = 'xiaopang_cloud_sync_pending_migration_v1';
const DEVICE_ID_STORAGE_KEY = 'xiaopang_cloud_sync_device_id_v1';
const LOCAL_BACKUPS_STORAGE_KEY = 'xiaopang_cloud_sync_local_backups_v1';
const MAX_LOCAL_BACKUP_SNAPSHOTS = 3;
const MAX_LOCAL_BACKUPS_TOTAL_BYTES = 700 * 1024;
const CUSTOM_PLAYLISTS_STORAGE_KEY = 'xiaopang_custom_playlists_v1';
const GIST_FILENAME = 'xiaopang-music-sync-v1.json';
const QUICK_MAX_PAYLOAD_BYTES = 480 * 1024;

const DEFAULT_CONFIG: CloudSyncConfig = {
  provider: 'quick',
  customDeviceName: '',
  autoSyncOnLaunch: true,
  autoSyncOnPlay: true,
  syncHistory: true,
  syncFavorites: true,
  syncListeningStats: true,
  quick: {
    syncCode: '',
    customSupabaseUrl: '',
    customSupabaseAnonKey: ''
  },
  webdav: {
    serverUrl: 'https://dav.jianguoyun.com/dav/',
    username: '',
    password: '',
    folderPath: '/XiaoPangNaiwaMusic',
    fileName: 'sync-data-v1.json'
  },
  github: {
    token: '',
    gistId: ''
  }
};

function structuredCloneCompat<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

const nativeSecretStore: AsyncSecretStoreAdapter = {
  getSecret: nativeSecureGetSecret,
  setSecret: nativeSecureSetSecret,
  removeSecret: nativeSecureRemoveSecret,
  getSecretAsync: nativeSecureGetSecretAsync,
  setSecretAsync: nativeSecureSetSecretAsync,
  removeSecretAsync: nativeSecureRemoveSecretAsync
};

function configStorageOptions() {
  // 桌面保险箱暂时不可用时仍按原生端处理，保留未迁移的凭据供下次重试。
  const desktop =
    typeof window !== 'undefined' && typeof window.api?.isSecureStorageAvailable === 'function';
  return {
    isNativeEnv: desktop || hasNativeSecretStore(),
    secretStore: nativeSecretStore,
    readStorage: () => localStorage.getItem(CONFIG_STORAGE_KEY),
    writeStorage: (json: string) => localStorage.setItem(CONFIG_STORAGE_KEY, json)
  };
}

function loadConfig(): CloudSyncConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    return hydrateAndMigrateCloudSyncConfig<CloudSyncConfig>({
      onPersistenceError: warnSecretPersistence,
      rawStoredJson: raw,
      defaultConfig: DEFAULT_CONFIG,
      ...configStorageOptions()
    });
  } catch {
    return structuredCloneCompat(DEFAULT_CONFIG);
  }
}

interface SyncBaselineMeta {
  lastSyncAt: number;
  lastSyncMsg: string;
  lastSyncProvider: string;
  lastSyncedRevision: number;
  lastRemoteUpdatedAt: number;
  lastSyncedLocalDigest: string;
  failureState: SyncFailureState;
}

function loadMeta(): SyncBaselineMeta {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        lastSyncAt: Number(parsed.lastSyncAt) || 0,
        lastSyncMsg: String(parsed.lastSyncMsg || ''),
        lastSyncProvider: String(parsed.lastSyncProvider || ''),
        lastSyncedRevision: Number(parsed.lastSyncedRevision) || 0,
        lastRemoteUpdatedAt: Number(parsed.lastRemoteUpdatedAt) || 0,
        lastSyncedLocalDigest: String(parsed.lastSyncedLocalDigest || ''),
        failureState: {
          lastFailureAt: Number(parsed.lastFailureAt) || 0,
          lastFailureCategory: (parsed.lastFailureCategory || '') as CloudSyncErrorCategory | '',
          lastFailureTitle: String(parsed.lastFailureTitle || ''),
          lastFailureReason: redactSyncSecrets(parsed.lastFailureReason || ''),
          lastFailureActionHint: String(parsed.lastFailureActionHint || ''),
          lastFailureRaw: redactSyncSecrets(parsed.lastFailureRaw || ''),
          consecutiveFailures: Math.max(0, Number(parsed.consecutiveFailures) || 0),
          alertedStreak: Boolean(parsed.alertedStreak),
          waitingForNetwork: false
        }
      };
    }
  } catch {
    // ignore
  }
  return {
    lastSyncAt: 0,
    lastSyncMsg: '',
    lastSyncProvider: '',
    lastSyncedRevision: 0,
    lastRemoteUpdatedAt: 0,
    lastSyncedLocalDigest: '',
    failureState: { ...INITIAL_SYNC_FAILURE_STATE }
  };
}

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 8) return existing;
    const generated = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return 'dev_local';
  }
}

function loadLocalCustomPlaylists(): SyncCustomPlaylist[] {
  try {
    const raw = localStorage.getItem(CUSTOM_PLAYLISTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLocalCustomPlaylists(list: SyncCustomPlaylist[]): void {
  try {
    localStorage.setItem(CUSTOM_PLAYLISTS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

interface HttpResp {
  statusCode: number;
  body: any;
  headers: Record<string, string>;
}

async function nativeAwareRequest(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
}): Promise<HttpResp> {
  const method = (options.method || 'GET').toUpperCase();
  const headers = options.headers || {};
  const timeout = options.timeout || 20000;

  // Android / iOS 原生壳走无跨域代理（彻底绕过 WebView CORS）
  if (isAndroid()) {
    const resp = await invokeAndroidAsync<any>(
      'http-request',
      {
        url: options.url,
        method,
        headers,
        body: options.body,
        timeout,
        scope: 'sync'
      },
      timeout + 5000
    );
    return {
      statusCode: Number(resp?.statusCode ?? 0),
      body: resp?.body ?? '',
      headers: resp?.headers || {}
    };
  }

  // Web / Safari PWA 走浏览器 fetch
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(options.url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : options.body,
      signal: controller.signal
    });
    const text = await res.text();
    let parsedBody: any = text;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsedBody = JSON.parse(trimmed);
      } catch {
        parsedBody = text;
      }
    }
    const respHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      respHeaders[k.toLowerCase()] = v;
    });
    return {
      statusCode: res.status,
      body: parsedBody,
      headers: respHeaders
    };
  } finally {
    window.clearTimeout(timer);
  }
}

function parseJsonBody(body: any): any | null {
  if (!body) return null;
  if (typeof body === 'object') return body;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeWebdavUrls(cfg: CloudSyncConfig['webdav']) {
  const base = cfg.serverUrl.trim().replace(/\/+$/, '');
  const cleanFolder = cfg.folderPath
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const cleanFile = encodeURIComponent((cfg.fileName || 'sync-data-v1.json').trim());
  const folderUrl = cleanFolder ? `${base}/${cleanFolder}` : base;
  const fileUrl = `${folderUrl}/${cleanFile}`;
  return { base, cleanFolder, folderUrl, fileUrl };
}

function loadLocalBackups(): LocalSyncBackupRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_BACKUPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return pruneBackupSnapshots(parsed, MAX_LOCAL_BACKUP_SNAPSHOTS);
  } catch {
    return [];
  }
}

function persistLocalBackups(records: LocalSyncBackupRecord[]): LocalSyncBackupRecord[] | null {
  // 只有用户明确删除最后一份备份时才允许清空。
  if (!records.length) {
    localStorage.removeItem(LOCAL_BACKUPS_STORAGE_KEY);
    return [];
  }
  const pruned = pruneBackupSnapshots(records, MAX_LOCAL_BACKUP_SNAPSHOTS);
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const measureBytes = (str: string) => (encoder ? encoder.encode(str).length : str.length * 2);

  for (let count = pruned.length; count >= 1; count--) {
    try {
      const candidate = pruned.slice(0, count);
      const serialized = JSON.stringify(candidate);
      if (count > 1 && measureBytes(serialized) > MAX_LOCAL_BACKUPS_TOTAL_BYTES) {
        continue;
      }
      localStorage.setItem(LOCAL_BACKUPS_STORAGE_KEY, serialized);
      return candidate;
    } catch {
      // 空间不足时继续裁减份数
    }
  }

  console.warn('[CloudSync] 无法保存新回滚快照，已保留原有备份');
  return null;
}

function detectDeviceName(): string {
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'Android 手机';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  return '网页端';
}

export const useCloudSyncStore = defineStore('cloudSync', () => {
  const config = ref<CloudSyncConfig>(loadConfig());
  const meta = loadMeta();
  const currentDeviceId = getOrCreateDeviceId();
  const lastSyncAt = ref<number>(meta.lastSyncAt || 0);
  const lastSyncMsg = ref<string>(meta.lastSyncMsg || '');
  const lastSyncProvider = ref<string>(meta.lastSyncProvider || '');
  const lastSyncedRevision = ref<number>(meta.lastSyncedRevision || 0);
  const lastRemoteUpdatedAt = ref<number>(meta.lastRemoteUpdatedAt || 0);
  const lastSyncedLocalDigest = ref<string>(meta.lastSyncedLocalDigest || '');
  const backupWriteFailed = ref(false);
  const localBackups = ref<LocalSyncBackupRecord[]>(loadLocalBackups());
  const pendingConflict = ref<PendingSyncConflict | null>(null);
  const pendingSyncPreview = ref<PendingSyncPreview | null>(null);
  const pendingRemoteDeletion = ref<PendingRemoteDeletion | null>(null);
  const hasPendingRemoteDeletion = computed(() => Boolean(pendingRemoteDeletion.value));
  const pendingSyncHostConfirm = ref<{
    hosts: string[];
    provider: SyncProvider;
    detectedAt: number;
  } | null>(null);
  const hasPendingSyncHostConfirm = computed(() =>
    Boolean(pendingSyncHostConfirm.value && pendingSyncHostConfirm.value.hosts.length > 0)
  );
  const lastDeletionUndo = ref<{
    backupId: string;
    deletedCount: number;
    summary: string;
    createdAt: number;
  } | null>(null);
  const lastHistoryTrimNotice = ref<{
    originalCount: number;
    keptCount: number;
    droppedCount: number;
    at: number;
  } | null>(null);
  const syncing = ref(false);
  const previewing = ref(false);
  const testing = ref(false);
  const quickSyncMode = ref<'v3' | 'legacy' | ''>('');
  const needsSecurityMigration = ref<boolean>(false);
  const migratedOldCodeDetected = ref<boolean>(false);
  const initialPendingMigration = hydratePendingMigrationState({
    rawMetaJson: (() => {
      try {
        return localStorage.getItem(PENDING_MIGRATION_META_KEY);
      } catch {
        return null;
      }
    })(),
    isNativeEnv: hasNativeSecretStore(),
    secretStore: nativeSecretStore
  });
  const pendingMigrationCode = ref<string>(initialPendingMigration.newCode || '');
  const pendingMigrationMeta = ref<PendingMigrationMeta | null>(initialPendingMigration.meta || null);
  const currentLegacySyncId = ref<string>('');
  let legacySyncIdSeq = 0;
  watch(
    () => config.value.quick.syncCode,
    async (rawCode) => {
      const seq = ++legacySyncIdSeq;
      const trimmed = String(rawCode || '').trim();
      if (!trimmed) {
        if (seq === legacySyncIdSeq) {
          currentLegacySyncId.value = '';
        }
        return;
      }
      try {
        const derived = await deriveLegacySyncId(normalizeSyncCode(trimmed));
        if (seq === legacySyncIdSeq) {
          currentLegacySyncId.value = derived;
        }
      } catch {
        if (seq === legacySyncIdSeq) {
          currentLegacySyncId.value = '';
        }
      }
    },
    { immediate: true }
  );
  const pendingMigrationMatchesCurrentCode = computed(
    () =>
      resolvePendingMigrationOwnership({
        pendingCode: pendingMigrationCode.value,
        pendingMeta: pendingMigrationMeta.value,
        currentOldSyncId: currentLegacySyncId.value
      }) === 'match'
  );
  const hasPendingMigration = computed(() => Boolean(pendingMigrationCode.value));
  const hasMismatchedPendingMigration = computed(
    () => Boolean(pendingMigrationCode.value) && !pendingMigrationMatchesCurrentCode.value
  );
  const lastMigrationNewCode = ref<string>(initialPendingMigration.newCode || '');
  const webDraftMigrationCode = ref<string>('');
  const webConfirmedMigrationCode = ref<string>('');
  const clearAllPendingMigrationRefsAndStorage = async () => {
    clearPendingMigrationState({
      isNativeEnv: hasNativeSecretStore(),
      secretStore: nativeSecretStore,
      removeMetaStorage: () => {
        localStorage.removeItem(PENDING_MIGRATION_META_KEY);
      }
    });
    if (hasNativeSecretStore()) {
      await clearPendingMigrationStateAsync({
        isNativeEnv: true,
        secretStore: nativeSecretStore,
        removeMetaStorage: () => {
          localStorage.removeItem(PENDING_MIGRATION_META_KEY);
        }
      });
    }
    pendingMigrationCode.value = '';
    pendingMigrationMeta.value = null;
    lastMigrationNewCode.value = '';
    webDraftMigrationCode.value = '';
    webConfirmedMigrationCode.value = '';
  };
  const abandonPendingMigration = async (): Promise<void> => {
    await clearAllPendingMigrationRefsAndStorage();
  };
  const clearPendingMigrationIfRestoredCode = async (
    recoveredCode: string,
    syncSucceeded: boolean
  ): Promise<boolean> => {
    if (
      !shouldClearPendingMigrationAfterRestore({
        recoveredCode,
        pendingMigrationCode: pendingMigrationCode.value,
        syncSucceeded
      })
    ) {
      return false;
    }
    await clearAllPendingMigrationRefsAndStorage();
    return true;
  };
  const prepareWebMigrationCode = (): string => {
    if (pendingMigrationMatchesCurrentCode.value) {
      const existingPending = String(pendingMigrationCode.value || '').trim();
      if (existingPending) {
        webDraftMigrationCode.value = existingPending;
        return existingPending;
      }
    }
    const nonReusablePending = String(pendingMigrationCode.value || '').trim();
    if (webDraftMigrationCode.value && webDraftMigrationCode.value !== nonReusablePending) {
      return webDraftMigrationCode.value;
    }
    let generated = generateFriendlySyncCode();
    while (nonReusablePending && generated === nonReusablePending) {
      generated = generateFriendlySyncCode();
    }
    webDraftMigrationCode.value = generated;
    return generated;
  };
  const offlineStore = useOfflineAvailabilityStore();

  const lastFailureAt = ref<number>(meta.failureState.lastFailureAt || 0);
  const lastFailureCategory = ref<CloudSyncErrorCategory | ''>(
    meta.failureState.lastFailureCategory || ''
  );
  const lastFailureTitle = ref<string>(meta.failureState.lastFailureTitle || '');
  const lastFailureReason = ref<string>(meta.failureState.lastFailureReason || '');
  const lastFailureActionHint = ref<string>(meta.failureState.lastFailureActionHint || '');
  const lastFailureRaw = ref<string>(meta.failureState.lastFailureRaw || '');
  const consecutiveFailures = ref<number>(meta.failureState.consecutiveFailures || 0);
  const alertedStreak = ref<boolean>(Boolean(meta.failureState.alertedStreak));
  const waitingForNetwork = ref<boolean>(false);

  const persistMetaStorage = () => {
    try {
      localStorage.setItem(
        META_STORAGE_KEY,
        JSON.stringify({
          lastSyncAt: lastSyncAt.value,
          lastSyncMsg: lastSyncMsg.value,
          lastSyncProvider: lastSyncProvider.value,
          lastSyncedRevision: lastSyncedRevision.value,
          lastRemoteUpdatedAt: lastRemoteUpdatedAt.value,
          lastSyncedLocalDigest: lastSyncedLocalDigest.value,
          lastFailureAt: lastFailureAt.value,
          lastFailureCategory: lastFailureCategory.value,
          lastFailureTitle: lastFailureTitle.value,
          lastFailureReason: lastFailureReason.value,
          lastFailureActionHint: lastFailureActionHint.value,
          lastFailureRaw: lastFailureRaw.value,
          consecutiveFailures: consecutiveFailures.value,
          alertedStreak: alertedStreak.value
        })
      );
    } catch {
      // ignore
    }
  };

  const applyFailureEvent = (event: SyncFailureEvent): { shouldToast: boolean } => {
    const prev: SyncFailureState = {
      lastFailureAt: lastFailureAt.value,
      lastFailureCategory: lastFailureCategory.value,
      lastFailureTitle: lastFailureTitle.value,
      lastFailureReason: lastFailureReason.value,
      lastFailureActionHint: lastFailureActionHint.value,
      lastFailureRaw: lastFailureRaw.value,
      consecutiveFailures: consecutiveFailures.value,
      alertedStreak: alertedStreak.value,
      waitingForNetwork: waitingForNetwork.value
    };
    const next = reduceSyncFailureState(prev, event);
    lastFailureAt.value = next.state.lastFailureAt;
    lastFailureCategory.value = next.state.lastFailureCategory;
    lastFailureTitle.value = next.state.lastFailureTitle;
    lastFailureReason.value = next.state.lastFailureReason;
    lastFailureActionHint.value = next.state.lastFailureActionHint;
    lastFailureRaw.value = next.state.lastFailureRaw;
    consecutiveFailures.value = next.state.consecutiveFailures;
    alertedStreak.value = next.state.alertedStreak;
    waitingForNetwork.value = next.state.waitingForNetwork;
    if (event.type === 'success' || event.type === 'failure') {
      persistMetaStorage();
    }
    return { shouldToast: next.shouldToast };
  };

  const getActiveSecretsList = (): string[] => [
    config.value.quick.syncCode,
    pendingMigrationCode.value,
    lastMigrationNewCode.value,
    config.value.quick.customSupabaseAnonKey,
    config.value.webdav.password,
    config.value.github.token
  ];

  const dismissMigrationNewCode = () => {
    lastMigrationNewCode.value = '';
  };

  const effectiveDeviceName = computed(() => {
    const custom = (config.value.customDeviceName || '').trim();
    return custom || detectDeviceName();
  });

  const setDeviceName = (name: string) => {
    config.value.customDeviceName = name.trim().slice(0, 32);
    saveConfig();
  };

  const recordLocalBackupSnapshot = async (
    reason: LocalBackupReason,
    existingSnapshot?: CloudSyncSnapshot
  ): Promise<string | null> => {
    try {
      const snap = existingSnapshot ? structuredCloneCompat(existingSnapshot) : await buildLocalSnapshot(80);
      // 精简历史列表长度与冗余字段，确保本地回滚快照受字节上限约束且不撑爆 localStorage
      if (snap.playHistory) {
        if (Array.isArray(snap.playHistory.musicHistory)) {
          snap.playHistory.musicHistory = snap.playHistory.musicHistory
            .slice(0, 80)
            .map(compactStoredTrackRecord);
        }
        if (Array.isArray(snap.playHistory.playlistHistory)) {
          snap.playHistory.playlistHistory = snap.playHistory.playlistHistory.slice(0, 40);
        }
        if (Array.isArray(snap.playHistory.albumHistory)) {
          snap.playHistory.albumHistory = snap.playHistory.albumHistory.slice(0, 40);
        }
        if (Array.isArray(snap.playHistory.podcastHistory)) {
          snap.playHistory.podcastHistory = snap.playHistory.podcastHistory.slice(0, 40);
        }
        if (Array.isArray(snap.playHistory.podcastRadioHistory)) {
          snap.playHistory.podcastRadioHistory = snap.playHistory.podcastRadioHistory.slice(0, 40);
        }
      }
      const record: LocalSyncBackupRecord = {
        id: `bak_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now(),
        reason,
        revision: Math.max(0, Number(snap.revision) || 0),
        deviceName: snap.deviceName || effectiveDeviceName.value,
        favoritesCount: snap.favoriteList?.length || 0,
        songsCount: snap.playHistory?.musicHistory?.length || 0,
        snapshot: snap
      };
      const next = pruneBackupSnapshots([record, ...localBackups.value], MAX_LOCAL_BACKUP_SNAPSHOTS);
      const saved = persistLocalBackups(next);
      backupWriteFailed.value = !saved;
      if (!saved) {
        localBackups.value = loadLocalBackups();
        return null;
      }
      localBackups.value = saved;
      return record.id;
    } catch {
      // ignore backup failure, never block sync
      return null;
    }
  };

  let playSyncTimer: number | null = null;
  let lastPlaySyncAt = 0;
  let favoriteSyncTimer: number | null = null;
  let favoriteResyncRetryScheduled = false;

  const effectiveSupabaseUrl = computed(() => {
    return (
      config.value.quick.customSupabaseUrl.trim() ||
      BUILTIN_QUICK_SYNC_CONFIG.supabaseUrl.trim()
    )
      .replace(/\/+$/, '')
      .replace(/\/rest\/v1$/i, '');
  });

  const effectiveSupabaseAnonKey = computed(() => {
    return (
      config.value.quick.customSupabaseAnonKey.trim() ||
      BUILTIN_QUICK_SYNC_CONFIG.supabaseAnonKey.trim()
    );
  });

  const hasQuickSyncEndpoint = computed(() => {
    return Boolean(effectiveSupabaseUrl.value && effectiveSupabaseAnonKey.value);
  });

  const isBuiltinQuickSyncReady = computed(() => hasBuiltinQuickSync());

  const isQuickSyncConfigured = computed(() => {
    return (
      hasQuickSyncEndpoint.value && validateSyncCode(config.value.quick.syncCode).valid
    );
  });

  const isWebdavConfigured = computed(() => {
    const w = config.value.webdav;
    return Boolean(w.serverUrl.trim() && w.username.trim() && w.password.trim());
  });

  const isGithubConfigured = computed(() => {
    return Boolean(config.value.github.token.trim());
  });

  const isConfigured = computed(() => {
    if (config.value.provider === 'quick') return isQuickSyncConfigured.value;
    if (config.value.provider === 'github') return isGithubConfigured.value;
    return isWebdavConfigured.value;
  });

  const isWaitingForNetwork = computed(
    () => isConfigured.value && (waitingForNetwork.value || offlineStore.isOffline)
  );

  const providerDisplayName = computed(() => {
    if (config.value.provider === 'quick') return '同步口令云';
    if (config.value.provider === 'github') return 'GitHub 云';
    return 'WebDAV';
  });

  const collectConfiguredSyncUrls = (): string[] => {
    const candidates = [
      config.value.quick.customSupabaseUrl,
      BUILTIN_QUICK_SYNC_CONFIG.supabaseUrl,
      config.value.webdav.serverUrl
    ];
    if (config.value.provider === 'github' || Boolean(config.value.github.token.trim())) {
      candidates.push('https://api.github.com', 'https://gist.githubusercontent.com');
    }
    return Array.from(
      new Set(
        candidates
          .map((u) => String(u || '').trim())
          .filter((u) => /^https:\/\//i.test(u))
      )
    );
  };

  const collectRawActiveSyncUrls = (providerOverride?: SyncProvider): string[] => {
    const p = providerOverride || config.value.provider;
    const candidates: string[] = [];
    if (p === 'quick') {
      if (config.value.quick.customSupabaseUrl.trim()) {
        candidates.push(config.value.quick.customSupabaseUrl);
      }
      if (BUILTIN_QUICK_SYNC_CONFIG.supabaseUrl.trim()) {
        candidates.push(BUILTIN_QUICK_SYNC_CONFIG.supabaseUrl);
      }
    } else if (p === 'webdav') {
      candidates.push(config.value.webdav.serverUrl);
    } else if (p === 'github') {
      candidates.push('https://api.github.com', 'https://gist.githubusercontent.com');
    }
    return Array.from(
      new Set(candidates.map((u) => String(u || '').trim()).filter(Boolean))
    );
  };

  const collectActiveSyncUrls = (providerOverride?: SyncProvider): string[] => {
    return collectRawActiveSyncUrls(providerOverride).filter((u) => /^https:\/\//i.test(u));
  };

  interface NativeHostRegistrationResult {
    ok: boolean;
    status: 'approved' | 'pending_confirmation' | 'rejected';
    pendingHosts: string[];
    errorMessage?: string;
  }

  const syncNativeAllowedHosts = async (options?: {
    interactive?: boolean;
    provider?: SyncProvider;
  }): Promise<NativeHostRegistrationResult> => {
    const activeRawUrls = options?.provider
      ? collectRawActiveSyncUrls(options.provider)
      : collectConfiguredSyncUrls();
    const preCheck = evaluateNativeSyncHostCheck({
      activeRawUrls,
      requireNonEmptyActiveUrls: Boolean(options?.provider),
      bridgeResponse: { status: 'approved', pendingHosts: [], rejectedUrls: [] }
    });
    if (!preCheck.ok) {
      pendingSyncHostConfirm.value = null;
      return {
        ok: false,
        status: preCheck.status,
        pendingHosts: preCheck.pendingHosts,
        errorMessage: preCheck.errorMessage
      };
    }

    if (!isAndroid()) {
      pendingSyncHostConfirm.value = null;
      return { ok: true, status: 'approved', pendingHosts: [] };
    }
    const interactive = Boolean(options?.interactive);
    const urls = options?.provider ? collectActiveSyncUrls(options.provider) : collectConfiguredSyncUrls();
    const retainUrls = collectConfiguredSyncUrls();
    try {
      const res = await invokeAndroidAsync<{
        ok?: boolean;
        status?: 'approved' | 'pending_confirmation' | 'rejected';
        pendingHosts?: string[];
        rejectedUrls?: string[];
      }>(
        'set-sync-hosts',
        { urls, retainUrls, interactive },
        interactive ? 60000 : 5000
      );
      const evaluation = evaluateNativeSyncHostCheck({
        activeRawUrls,
        requireNonEmptyActiveUrls: Boolean(options?.provider),
        bridgeResponse: res
      });
      if (evaluation.ok) {
        pendingSyncHostConfirm.value = null;
        return { ok: true, status: 'approved', pendingHosts: [] };
      }
      if (evaluation.pendingHosts.length > 0) {
        pendingSyncHostConfirm.value = {
          hosts: evaluation.pendingHosts,
          provider: options?.provider || config.value.provider,
          detectedAt: Date.now()
        };
      } else {
        pendingSyncHostConfirm.value = null;
      }
      return {
        ok: false,
        status: evaluation.status,
        pendingHosts: evaluation.pendingHosts,
        errorMessage: evaluation.errorMessage
      };
    } catch (err) {
      const failed = evaluateNativeSyncHostCheck({
        activeRawUrls,
        requireNonEmptyActiveUrls: Boolean(options?.provider),
        bridgeError: err
      });
      return {
        ok: false,
        status: failed.status,
        pendingHosts: [],
        errorMessage: failed.errorMessage
      };
    }
  };

  // 启动/升级后以静默模式探测已保存同步地址；若为新增或升级前旧自定义主机，标记「待确认」而不主动弹窗
  void syncNativeAllowedHosts({ interactive: false });

  const saveConfig = (next?: CloudSyncConfig) => {
    if (next) {
      config.value = {
        ...DEFAULT_CONFIG,
        ...next,
        quick: { ...DEFAULT_CONFIG.quick, ...next.quick },
        webdav: { ...DEFAULT_CONFIG.webdav, ...next.webdav },
        github: { ...DEFAULT_CONFIG.github, ...next.github }
      };
    }
    persistCloudSyncConfigSecurely<CloudSyncConfig>({
      onPersistenceError: warnSecretPersistence,
      config: config.value,
      ...configStorageOptions()
    });
    void syncNativeAllowedHosts({ interactive: false });
  };

  const saveMeta = (
    msg: string,
    providerLabel: string,
    baseline?: { revision?: number; remoteUpdatedAt?: number; localDigest?: string }
  ) => {
    lastSyncAt.value = Date.now();
    lastSyncMsg.value = msg;
    lastSyncProvider.value = providerLabel;
    if (baseline) {
      if (typeof baseline.revision === 'number') {
        lastSyncedRevision.value = baseline.revision;
      }
      if (typeof baseline.remoteUpdatedAt === 'number' && baseline.remoteUpdatedAt > 0) {
        lastRemoteUpdatedAt.value = baseline.remoteUpdatedAt;
      }
      if (typeof baseline.localDigest === 'string') {
        lastSyncedLocalDigest.value = baseline.localDigest;
      }
    }
    persistMetaStorage();
  };

  /**
   * 打包本地所有个人数据快照（含单调递增 revision 与 clientUpdatedAt）
   */
  const buildLocalSnapshot = async (maxSongsOverride?: number): Promise<CloudSyncSnapshot> => {
    const playHistoryStore = usePlayHistoryStore();
    const favoriteStore = useFavoriteStore();
    const listeningStatsStore = useListeningStatsStore();
    const settingsStore = useSettingsStore();

    if (config.value.syncListeningStats) {
      await listeningStatsStore.refreshStats();
    }

    const now = Date.now();
    const prefData: Record<string, any> = {};
    for (const key of SYNCABLE_PREF_KEYS) {
      if (settingsStore.setData && settingsStore.setData[key] !== undefined) {
        prefData[key] = structuredCloneCompat(settingsStore.setData[key]);
      }
    }

    const snapshot: CloudSyncSnapshot = {
      schema: 'xiaopang-music-sync-v1',
      revision: Math.max(0, lastSyncedRevision.value),
      clientUpdatedAt: now,
      updatedAt: now,
      deviceId: currentDeviceId,
      deviceName: effectiveDeviceName.value,
      customPlaylists: loadLocalCustomPlaylists(),
      preferences: {
        updatedAt: settingsStore.preferencesUpdatedAt,
        data: prefData
      }
    };

    if (config.value.syncHistory) {
      const compact = playHistoryStore.getCompactSnapshot();
      if (maxSongsOverride && compact.musicHistory.length > maxSongsOverride) {
        compact.musicHistory = compact.musicHistory.slice(0, maxSongsOverride);
      }
      snapshot.playHistory = compact;
    }
    if (config.value.syncFavorites) {
      snapshot.favoriteList = [...favoriteStore.favoriteList];
      const favoriteTrackSnapshots = favoriteStore.exportExternalFavoriteSnapshots(playHistoryStore.musicHistory);
      if (Object.keys(favoriteTrackSnapshots).length) snapshot.favoriteTrackSnapshots = favoriteTrackSnapshots;
      snapshot.dislikeList = [...favoriteStore.dislikeList];
    }
    if (config.value.syncListeningStats) {
      snapshot.listeningStats = structuredCloneCompat(listeningStatsStore.stats);
    }

    const tombState = syncTombstoneStore.getState(now);
    const snapshotTombstones: SyncTombstones = {};
    if (config.value.syncFavorites) {
      if (tombState.tombstones.favorites && Object.keys(tombState.tombstones.favorites).length > 0) {
        snapshotTombstones.favorites = tombState.tombstones.favorites;
      }
      if (tombState.tombstones.dislikes && Object.keys(tombState.tombstones.dislikes).length > 0) {
        snapshotTombstones.dislikes = tombState.tombstones.dislikes;
      }
    }
    if (
      tombState.tombstones.customPlaylists &&
      Object.keys(tombState.tombstones.customPlaylists).length > 0
    ) {
      snapshotTombstones.customPlaylists = tombState.tombstones.customPlaylists;
    }
    if (
      tombState.tombstones.playlistTracks &&
      Object.keys(tombState.tombstones.playlistTracks).length > 0
    ) {
      snapshotTombstones.playlistTracks = tombState.tombstones.playlistTracks;
    }
    if (
      config.value.syncHistory &&
      tombState.tombstones.playHistory &&
      Object.keys(tombState.tombstones.playHistory).length > 0
    ) {
      snapshotTombstones.playHistory = tombState.tombstones.playHistory;
    }
    if (Object.keys(snapshotTombstones).length > 0) {
      snapshot.tombstones = snapshotTombstones;
    }

    const filteredTimestamps = filterItemTimestampsToSnapshot(tombState.itemTimestamps, snapshot);
    if (Object.keys(filteredTimestamps).length > 0) {
      snapshot.itemTimestamps = filteredTimestamps;
    }

    return snapshot;
  };

  /**
   * 将远端/合并快照应用到本地各 Store 与配置项
   */
  const applyRemoteSnapshot = async (
    remote: Partial<CloudSyncSnapshot> | null,
    mode: 'merge' | 'replace' = 'merge',
    options: { restoreFromBackup?: boolean; backupAlreadyRecorded?: boolean } = {}
  ): Promise<{ songsCount: number; favoritesCount: number; totalSeconds: number }> => {
    const playHistoryStore = usePlayHistoryStore();
    const favoriteStore = useFavoriteStore();
    const listeningStatsStore = useListeningStatsStore();
    const settingsStore = useSettingsStore();

    if (remote && typeof remote === 'object') {
      const nextPrefs: Record<string, any> = {};
      if (remote.preferences?.data && typeof remote.preferences.data === 'object') {
        for (const key of SYNCABLE_PREF_KEYS) {
          if (remote.preferences.data[key] !== undefined) {
            nextPrefs[key] = structuredCloneCompat(remote.preferences.data[key]);
          }
        }
      }
      const hasPrefChanges =
        Object.keys(nextPrefs).length > 0 &&
        haveSyncablePreferencesChanged(settingsStore.setData, nextPrefs);
      if (hasPrefChanges && !options.restoreFromBackup && !options.backupAlreadyRecorded) {
        await recordLocalBackupSnapshot('before-prefs-overwrite');
      }

      if (config.value.syncHistory && remote.playHistory) {
        playHistoryStore.mergeRemoteHistory(remote.playHistory, mode);
      }
      if (config.value.syncFavorites && (remote.favoriteList || remote.dislikeList)) {
        favoriteStore.mergeRemoteFavorites(
          remote.favoriteList, remote.dislikeList, mode, remote.favoriteTrackSnapshots
        );
      }
      if (Array.isArray(remote.customPlaylists)) {
        saveLocalCustomPlaylists(remote.customPlaylists);
      }
      if (config.value.syncListeningStats && remote.listeningStats) {
        await listeningStatsStore.mergeRemoteStats(remote.listeningStats);
      }
      if (Object.keys(nextPrefs).length > 0) {
        if (options.restoreFromBackup) {
          settingsStore.setSetData(nextPrefs, { source: 'user' });
        } else {
          settingsStore.applySyncedPreferences(nextPrefs, resolvePreferencesUpdatedAt(remote));
        }
      }

      if (options.restoreFromBackup) {
        syncTombstoneStore.markRestoredSnapshot(remote, mode);
      } else {
        const curState = syncTombstoneStore.getState();
        const nextTombstones: SyncTombstones = {
          ...(config.value.syncFavorites
            ? {
                ...(remote.tombstones?.favorites ? { favorites: remote.tombstones.favorites } : {}),
                ...(remote.tombstones?.dislikes ? { dislikes: remote.tombstones.dislikes } : {})
              }
            : {
                ...(curState.tombstones.favorites ? { favorites: curState.tombstones.favorites } : {}),
                ...(curState.tombstones.dislikes ? { dislikes: curState.tombstones.dislikes } : {})
              }),
          ...(Array.isArray(remote.customPlaylists)
            ? {
                ...(remote.tombstones?.customPlaylists
                  ? { customPlaylists: remote.tombstones.customPlaylists }
                  : {}),
                ...(remote.tombstones?.playlistTracks
                  ? { playlistTracks: remote.tombstones.playlistTracks }
                  : {})
              }
            : {
                ...(curState.tombstones.customPlaylists
                  ? { customPlaylists: curState.tombstones.customPlaylists }
                  : {}),
                ...(curState.tombstones.playlistTracks
                  ? { playlistTracks: curState.tombstones.playlistTracks }
                  : {})
              }),
          ...(config.value.syncHistory
            ? remote.tombstones?.playHistory
              ? { playHistory: remote.tombstones.playHistory }
              : {}
            : curState.tombstones.playHistory
              ? { playHistory: curState.tombstones.playHistory }
              : {})
        };
        const nextItemTs: SyncItemTimestamps = {
          ...(config.value.syncFavorites
            ? {
                ...(remote.itemTimestamps?.favorites
                  ? { favorites: remote.itemTimestamps.favorites }
                  : {}),
                ...(remote.itemTimestamps?.dislikes ? { dislikes: remote.itemTimestamps.dislikes } : {})
              }
            : {
                ...(curState.itemTimestamps.favorites
                  ? { favorites: curState.itemTimestamps.favorites }
                  : {}),
                ...(curState.itemTimestamps.dislikes
                  ? { dislikes: curState.itemTimestamps.dislikes }
                  : {})
              }),
          ...(Array.isArray(remote.customPlaylists)
            ? {
                ...(remote.itemTimestamps?.customPlaylists
                  ? { customPlaylists: remote.itemTimestamps.customPlaylists }
                  : {}),
                ...(remote.itemTimestamps?.playlistTracks
                  ? { playlistTracks: remote.itemTimestamps.playlistTracks }
                  : {})
              }
            : {
                ...(curState.itemTimestamps.customPlaylists
                  ? { customPlaylists: curState.itemTimestamps.customPlaylists }
                  : {}),
                ...(curState.itemTimestamps.playlistTracks
                  ? { playlistTracks: curState.itemTimestamps.playlistTracks }
                  : {})
              }),
          ...(config.value.syncHistory
            ? remote.itemTimestamps?.playHistory
              ? { playHistory: remote.itemTimestamps.playHistory }
              : {}
            : curState.itemTimestamps.playHistory
              ? { playHistory: curState.itemTimestamps.playHistory }
              : {})
        };
        syncTombstoneStore.replaceState(nextTombstones, nextItemTs);
      }
    }

    if (config.value.syncListeningStats && (!remote || !remote.listeningStats)) {
      await listeningStatsStore.refreshStats();
    }

    return {
      songsCount: playHistoryStore.musicHistory.length,
      favoritesCount: favoriteStore.favoriteList.length,
      totalSeconds: listeningStatsStore.stats.totalSeconds
    };
  };

  const buildSnapshotSummary = (snap: Partial<CloudSyncSnapshot>, fallbackUpdatedAt = 0) => ({
    revision: Math.max(0, Number(snap.revision) || 0),
    updatedAt: Number(snap.clientUpdatedAt || snap.updatedAt || fallbackUpdatedAt) || 0,
    deviceName: snap.deviceName || '其他设备',
    songsCount: snap.playHistory?.musicHistory?.length || 0,
    favoritesCount: snap.favoriteList?.length || 0,
    playlistsCount: snap.customPlaylists?.length || 0
  });

  type SyncDecision =
    | { status: 'conflict' }
    | { status: 'pending-deletion-confirm'; diff: SyncApplyDiff }
    | {
        status: 'use-remote-done';
        counts: { songsCount: number; favoritesCount: number; totalSeconds: number };
        revision: number;
        remoteUpdatedAt: number;
        localDigest: string;
        applyDiff: SyncApplyDiff;
        backupId: string | null;
      }
    | {
        status: 'upload';
        snapshotToUpload: CloudSyncSnapshot;
        snapshotToApply?: CloudSyncSnapshot;
        localSnapshotBefore?: CloudSyncSnapshot;
        backupReason?: LocalBackupReason;
        backupId?: string | null;
        applyDiff: SyncApplyDiff;
        counts: { songsCount: number; favoritesCount: number; totalSeconds: number };
      };

  const finalizeApplyOutcomes = (
    applyDiff: SyncApplyDiff,
    backupId: string | null | undefined,
    recordUndoOnDelete = true
  ): { changeSummary: string; addedCount: number; deletedCount: number; undoBackupId?: string } => {
    const changeSummary = formatSyncChangeSummary(applyDiff);
    let undoBackupId: string | undefined;
    if (recordUndoOnDelete && applyDiff.totalDeleted > 0 && backupId) {
      lastDeletionUndo.value = {
        backupId,
        deletedCount: applyDiff.totalDeleted,
        summary: changeSummary,
        createdAt: Date.now()
      };
      undoBackupId = backupId;
    }
    return {
      changeSummary,
      addedCount: applyDiff.totalAdded,
      deletedCount: applyDiff.totalDeleted,
      undoBackupId
    };
  };

  /**
   * 上传/迁移提交成功后落地本机数据的统一协调流程：
   * 重新读取当前本机最新快照并与已上传/合并快照按 LWW+墓碑规则合并，
   * 确保上传期间发生的收藏/删除/播放/设置改动全部保留并在下次同步时上传。
   */
  const reconcileAndApplyAfterUpload = async (params: {
    localBeforeUpload?: CloudSyncSnapshot | null;
    uploadedSnapshot: CloudSyncSnapshot;
    snapshotToApply?: CloudSyncSnapshot | null;
    fallbackApplyDiff: SyncApplyDiff;
    fallbackCounts: { songsCount: number; favoritesCount: number; totalSeconds: number };
    backupReason?: LocalBackupReason;
    backupId?: string | null;
    recordUndoOnDelete?: boolean;
  }): Promise<{
    finalCounts: { songsCount: number; favoritesCount: number; totalSeconds: number };
    outcome: { changeSummary: string; addedCount: number; deletedCount: number; undoBackupId?: string };
    syncedLocalDigest: string;
    hasInFlightLocalChanges: boolean;
  }> => {
    const freshLocalAfterUpload = await buildLocalSnapshot();
    const enabledCategories = {
      syncHistory: config.value.syncHistory,
      syncFavorites: config.value.syncFavorites,
      syncListeningStats: config.value.syncListeningStats
    };
    const reconciled =
      !params.localBeforeUpload && params.snapshotToApply
        ? (() => {
            const uploadedDigest = computeSyncSnapshotDigest(
              filterSnapshotBySyncCategories(params.snapshotToApply, enabledCategories)
            );
            const mergedRecover = smartMergeCloudSnapshots(
              freshLocalAfterUpload,
              params.snapshotToApply
            );
            mergedRecover.revision = params.snapshotToApply.revision;
            const mergedDigest = computeSyncSnapshotDigest(
              filterSnapshotBySyncCategories(mergedRecover, enabledCategories)
            );
            return {
              hasInFlightLocalChanges: mergedDigest !== uploadedDigest,
              snapshotToApply: mergedRecover,
              syncedLocalDigest: uploadedDigest,
              postApplyDigest: mergedDigest
            };
          })()
        : reconcilePostUploadSnapshot({
            localBeforeUpload: params.localBeforeUpload || freshLocalAfterUpload,
            uploadedSnapshot: params.uploadedSnapshot,
            snapshotToApply: params.snapshotToApply ?? null,
            freshLocalAfterUpload,
            enabledCategories
          });

    let backupId: string | null = params.backupId ?? null;
    if (!reconciled.snapshotToApply) {
      if (params.backupReason && !backupId) {
        backupId = await recordLocalBackupSnapshot(params.backupReason, freshLocalAfterUpload);
      }
      const outcome = finalizeApplyOutcomes(
        params.fallbackApplyDiff,
        backupId,
        params.recordUndoOnDelete
      );
      let finalSyncedLocalDigest = reconciled.syncedLocalDigest;
      if (!reconciled.hasInFlightLocalChanges) {
        const postApplyLocal = await buildLocalSnapshot();
        finalSyncedLocalDigest = computeSyncSnapshotDigest(postApplyLocal);
      }
      return {
        finalCounts: params.fallbackCounts,
        outcome,
        syncedLocalDigest: finalSyncedLocalDigest,
        hasInFlightLocalChanges: reconciled.hasInFlightLocalChanges
      };
    }

    const effectiveApplyDiff = computeSyncApplyDiff(
      freshLocalAfterUpload,
      reconciled.snapshotToApply
    );
    if (params.backupReason && !backupId) {
      backupId = await recordLocalBackupSnapshot(params.backupReason, freshLocalAfterUpload);
    }
    const finalCounts = await applyRemoteSnapshot(reconciled.snapshotToApply, 'replace', {
      backupAlreadyRecorded: Boolean(backupId)
    });
    const outcome = finalizeApplyOutcomes(
      effectiveApplyDiff,
      backupId,
      params.recordUndoOnDelete
    );
    let finalSyncedLocalDigest = reconciled.syncedLocalDigest;
    if (!reconciled.hasInFlightLocalChanges) {
      const postApplyLocal = await buildLocalSnapshot();
      finalSyncedLocalDigest = computeSyncSnapshotDigest(postApplyLocal);
    }
    return {
      finalCounts,
      outcome,
      syncedLocalDigest: finalSyncedLocalDigest,
      hasInFlightLocalChanges: reconciled.hasInFlightLocalChanges
    };
  };

  /**
   * 统一执行版本冲突检测与合并决策（三端协议共用）
   */
  const evaluateAndPrepareSyncWrite = async (
    provider: SyncProvider,
    remoteSnapshot: CloudSyncSnapshot | null,
    remoteUpdatedAt: number,
    silent: boolean,
    strategy?: ConflictResolutionStrategy,
    options: { deferApply?: boolean; approvedDeletionKeys?: ReadonlySet<string> } = {}
  ): Promise<SyncDecision> => {
    const localSnapshot = await buildLocalSnapshot();

    if (remoteSnapshot && !strategy) {
      const detection = detectSyncConflict({
        localSnapshot,
        remoteSnapshot,
        remoteUpdatedAt,
        lastRemoteUpdatedAt: lastRemoteUpdatedAt.value,
        lastSyncedRevision: lastSyncedRevision.value,
        lastSyncedLocalDigest: lastSyncedLocalDigest.value,
        currentDeviceId
      });

      if (detection.hasConflict && !silent) {
        pendingConflict.value = {
          provider,
          localSnapshot,
          remoteSnapshot,
          remoteUpdatedAt,
          reason: detection.reason,
          localSummary: buildSnapshotSummary(localSnapshot, localSnapshot.clientUpdatedAt),
          remoteSummary: buildSnapshotSummary(remoteSnapshot, remoteUpdatedAt),
          diffPreview: computeSyncConflictDiff(localSnapshot, remoteSnapshot)
        };
        return { status: 'conflict' };
      }
    }

    if (strategy === 'use-remote' && remoteSnapshot) {
      const applyDiff = computeSyncApplyDiff(localSnapshot, remoteSnapshot);
      const confirmCheck = evaluateDeletionConfirmation(applyDiff, options.approvedDeletionKeys);
      if (confirmCheck.needsConfirmation) {
        pendingRemoteDeletion.value = {
          provider,
          strategy: 'use-remote',
          localSnapshot,
          remoteSnapshot,
          targetSnapshot: remoteSnapshot,
          remoteUpdatedAt,
          diff: applyDiff,
          modalOpen: resolvePendingDeletionModalOpen(
            Boolean(pendingRemoteDeletion.value?.modalOpen),
            silent
          ),
          remoteDeviceName: remoteSnapshot.deviceName || '其他设备',
          maxRemoteTombstoneTs: getMaxTombstoneTimestamp(remoteSnapshot.tombstones)
        };
        return { status: 'pending-deletion-confirm', diff: applyDiff };
      }
      const backupId = await recordLocalBackupSnapshot('before-use-remote', localSnapshot);
      const counts = await applyRemoteSnapshot(remoteSnapshot, 'replace', {
        backupAlreadyRecorded: Boolean(backupId)
      });
      const alignedLocal = await buildLocalSnapshot();
      return {
        status: 'use-remote-done',
        counts,
        revision: Math.max(Number(remoteSnapshot.revision) || 0, 1),
        remoteUpdatedAt: remoteUpdatedAt || remoteSnapshot.clientUpdatedAt || remoteSnapshot.updatedAt || Date.now(),
        localDigest: computeSyncSnapshotDigest(alignedLocal),
        applyDiff,
        backupId
      };
    }

    if (strategy === 'overwrite-remote') {
      let backupId: string | null = null;
      if (!options.deferApply) {
        backupId = await recordLocalBackupSnapshot('before-overwrite', localSnapshot);
      }
      const now = Date.now();
      const nextRev = Math.max(localSnapshot.revision, Number(remoteSnapshot?.revision) || 0) + 1;
      const snapshotToUpload: CloudSyncSnapshot = {
        ...localSnapshot,
        revision: nextRev,
        clientUpdatedAt: now,
        updatedAt: now
      };
      const applyDiff = computeSyncApplyDiff(localSnapshot, snapshotToUpload);
      const counts = {
        songsCount: localSnapshot.playHistory?.musicHistory?.length || 0,
        favoritesCount: localSnapshot.favoriteList?.length || 0,
        totalSeconds: localSnapshot.listeningStats?.totalSeconds || 0
      };
      return {
        status: 'upload',
        snapshotToUpload,
        localSnapshotBefore: localSnapshot,
        backupReason: 'before-overwrite',
        backupId,
        applyDiff,
        counts
      };
    }

    // 默认或用户选择「智能合并（推荐）」：同步前先保留一份本地回滚快照，再按 ID 去重并集 + 较新配置保留
    const mergedSnapshot = smartMergeCloudSnapshots(localSnapshot, remoteSnapshot);
    const applyDiff = computeSyncApplyDiff(localSnapshot, mergedSnapshot);
    const mergeConfirmCheck = remoteSnapshot
      ? evaluateDeletionConfirmation(applyDiff, options.approvedDeletionKeys)
      : { needsConfirmation: false, unapprovedItems: [] };
    if (mergeConfirmCheck.needsConfirmation) {
      pendingRemoteDeletion.value = {
        provider,
        strategy: strategy || 'smart-merge',
        localSnapshot,
        remoteSnapshot: remoteSnapshot!,
        targetSnapshot: mergedSnapshot,
        remoteUpdatedAt,
        diff: applyDiff,
        modalOpen: resolvePendingDeletionModalOpen(
          Boolean(pendingRemoteDeletion.value?.modalOpen),
          silent
        ),
        remoteDeviceName: remoteSnapshot!.deviceName || '其他设备',
        maxRemoteTombstoneTs: getMaxTombstoneTimestamp(remoteSnapshot!.tombstones)
      };
      return { status: 'pending-deletion-confirm', diff: applyDiff };
    }
    if (options.deferApply) {
      return {
        status: 'upload',
        snapshotToUpload: mergedSnapshot,
        snapshotToApply: mergedSnapshot,
        localSnapshotBefore: localSnapshot,
        backupReason: remoteSnapshot ? 'before-merge' : undefined,
        applyDiff,
        counts: {
          songsCount: mergedSnapshot.playHistory?.musicHistory?.length || 0,
          favoritesCount: mergedSnapshot.favoriteList?.length || 0,
          totalSeconds: mergedSnapshot.listeningStats?.totalSeconds || 0
        }
      };
    }
    let backupId: string | null = null;
    if (remoteSnapshot) {
      backupId = await recordLocalBackupSnapshot('before-merge', localSnapshot);
    }
    const counts = await applyRemoteSnapshot(mergedSnapshot, 'replace', {
      backupAlreadyRecorded: Boolean(backupId)
    });
    return { status: 'upload', snapshotToUpload: mergedSnapshot, applyDiff, backupId, counts };
  };

  // ==================== 方案 1：专属同步口令（Supabase 端到端加密云同步） ====================

  const getSupabaseHeaders = () => {
    const key = effectiveSupabaseAnonKey.value;
    const headers: Record<string, string> = {
      apikey: key,
      'Content-Type': 'application/json; charset=utf-8'
    };
    // 兼容传统 JWT anon key 与新版 sb_publishable_ key
    if (key.startsWith('eyJ')) {
      headers.Authorization = `Bearer ${key}`;
    }
    return headers;
  };

  const buildClassifiedFailureResult = (input: {
    statusCode?: number;
    errorCode?: string;
    rawMessage?: unknown;
    provider?: SyncProvider;
    fallbackMessage?: string;
    extraSecrets?: Array<string | undefined | null>;
  }): CloudSyncResult => {
    const secrets = [...(input.extraSecrets || []), ...getActiveSecretsList()];
    const safeRaw = redactSyncSecrets(input.rawMessage ?? input.fallbackMessage ?? '', secrets);
    const errorInfo = classifyCloudSyncError({
      statusCode: input.statusCode,
      errorCode: input.errorCode,
      rawMessage: safeRaw,
      provider: input.provider || config.value.provider,
      isNativeEnv: isAndroid(),
      activeSecrets: secrets
    });
    const baseMsg = input.fallbackMessage
      ? redactSyncSecrets(input.fallbackMessage, secrets)
      : `${errorInfo.title}：${errorInfo.reason}`;
    return {
      ok: false,
      message: baseMsg,
      errorInfo
    };
  };

  const extractBodyErrorText = (body: any): string => {
    if (!body) return '';
    if (typeof body === 'string') return body;
    if (typeof body === 'object') {
      const msg = body.message || body.error_description || body.hint || body.error || '';
      const code = body.code || body.error || '';
      return [code, msg].filter(Boolean).join(' ') || JSON.stringify(body);
    }
    return String(body);
  };

  const testQuickSyncConnection = async (): Promise<CloudSyncResult> => {
    if (!hasQuickSyncEndpoint.value) {
      return {
        ok: false,
        message: '尚未配置同步口令云服务地址（请在下方折叠栏填入 Supabase URL 和公开 Key）'
      };
    }
    const hostCheck = await syncNativeAllowedHosts({ interactive: true, provider: 'quick' });
    if (!hostCheck.ok) {
      return {
        ok: false,
        pendingHostConfirm: true,
        message: '已取消放行自建同步服务器，请确认地址可信后再测试连接'
      };
    }
    testing.value = true;
    try {
      const resp = await nativeAwareRequest({
        url: `${effectiveSupabaseUrl.value}/rest/v1/rpc/ping_sync`,
        method: 'POST',
        headers: getSupabaseHeaders(),
        body: '{}',
        timeout: 15000
      });
      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        return { ok: true, message: '云同步服务器连接正常！' };
      }
      if (resp.statusCode === 401 || resp.statusCode === 403) {
        return buildClassifiedFailureResult({
          statusCode: resp.statusCode,
          rawMessage: extractBodyErrorText(resp.body),
          provider: 'quick',
          fallbackMessage: 'Supabase Key 校验失败（401/403），请确认填写了 anon/publishable key'
        });
      }
      if (resp.statusCode === 404) {
        return buildClassifiedFailureResult({
          statusCode: 404,
          rawMessage: extractBodyErrorText(resp.body) || 'HTTP 404 RPC ping_sync missing',
          provider: 'quick',
          fallbackMessage: '未找到同步接口，请确认已在 Supabase SQL Editor 中执行了 schema.sql'
        });
      }
      return buildClassifiedFailureResult({
        statusCode: resp.statusCode,
        rawMessage: extractBodyErrorText(resp.body) || `HTTP ${resp.statusCode}`,
        provider: 'quick'
      });
    } catch (err: any) {
      return buildClassifiedFailureResult({
        rawMessage: err?.message || err || '网络异常',
        provider: 'quick'
      });
    } finally {
      testing.value = false;
    }
  };

  const buildMigratedMarkerStopResult = (
    extraSecrets?: Array<string | undefined | null>,
    currentOldSyncId?: string | null
  ): CloudSyncResult => {
    migratedOldCodeDetected.value = true;
    needsSecurityMigration.value = false;
    quickSyncMode.value = '';
    const secrets = [...(extraSecrets || []), ...getActiveSecretsList()];
    const rawDetail = redactSyncSecrets(
      'migrated_old_sync_code: legacy record already marked xiaopang-music-sync-migrated-v1',
      secrets
    );
    return buildMigratedMarkerStopOutcome({
      pendingMigrationCode: pendingMigrationCode.value,
      pendingMigrationOldSyncId: pendingMigrationMeta.value?.oldSyncId || '',
      currentOldSyncId: currentOldSyncId || currentLegacySyncId.value || '',
      rawDetail
    });
  };

  interface QuickBlobFetchOutcome {
    ok: boolean;
    found: boolean;
    payload: string | null;
    serverUpdatedAt: number;
    statusCode?: number;
    errorResult?: CloudSyncResult;
  }

  const fetchQuickBlobBySyncId = async (
    targetSyncId: string,
    extraSecrets?: Array<string | undefined | null>
  ): Promise<QuickBlobFetchOutcome> => {
    const getRes = await nativeAwareRequest({
      url: `${effectiveSupabaseUrl.value}/rest/v1/rpc/get_sync_blob`,
      method: 'POST',
      headers: getSupabaseHeaders(),
      body: JSON.stringify({ p_sync_id: targetSyncId }),
      timeout: 20000
    });
    if (getRes.statusCode < 200 || getRes.statusCode >= 300) {
      const bodyErr = extractBodyErrorText(getRes.body);
      return {
        ok: false,
        found: false,
        payload: null,
        serverUpdatedAt: 0,
        statusCode: getRes.statusCode,
        errorResult: buildClassifiedFailureResult({
          statusCode: getRes.statusCode,
          errorCode: getRes.statusCode === 401 || getRes.statusCode === 403 ? undefined : parseJsonBody(getRes.body)?.error,
          rawMessage: bodyErr || `读取云端记录失败（HTTP ${getRes.statusCode}）`,
          provider: 'quick',
          extraSecrets
        })
      };
    }
    const getBody = parseJsonBody(getRes.body);
    return {
      ok: true,
      found: Boolean(getBody?.found),
      payload: typeof getBody?.payload === 'string' ? getBody.payload : null,
      serverUpdatedAt: Number(getBody?.updated_at) || 0
    };
  };

  type QuickBlobLookupResolution =
    | {
        ok: true;
        mode: 'v3' | 'legacy';
        syncId: string;
        found: boolean;
        payload: string | null;
        serverUpdatedAt: number;
      }
    | {
        ok: false;
        migratedOldCode?: boolean;
        result: CloudSyncResult;
      };

  /**
   * 双轨查询同步口令云端记录：
   * 1. 优先查询 v3 (PBKDF2 600k + HKDF) syncId；
   * 2. 若未命中则回查旧版 legacySyncId (SHA-256)；
   * 3. 若命中“已迁移”空标记则立即停止（禁止覆盖写入）。
   */
  const resolveQuickBlobForCode = async (
    normalizedCode: string,
    options?: { preferredSyncId?: string; preferredMode?: 'v3' | 'legacy' }
  ): Promise<QuickBlobLookupResolution> => {
    const v3SyncId = await deriveSyncId(normalizedCode);

    if (options?.preferredSyncId && options?.preferredMode === 'legacy') {
      const directLegacy = await fetchQuickBlobBySyncId(options.preferredSyncId, [normalizedCode]);
      if (!directLegacy.ok) {
        return { ok: false, result: directLegacy.errorResult! };
      }
      if (directLegacy.found && directLegacy.payload && isMigratedSyncMarker(directLegacy.payload)) {
        return {
          ok: false,
          migratedOldCode: true,
          result: buildMigratedMarkerStopResult([normalizedCode], options.preferredSyncId)
        };
      }
      if (directLegacy.found) {
        return {
          ok: true,
          mode: 'legacy',
          syncId: options.preferredSyncId,
          found: true,
          payload: directLegacy.payload,
          serverUpdatedAt: directLegacy.serverUpdatedAt
        };
      }
    }

    const v3Res = await fetchQuickBlobBySyncId(v3SyncId, [normalizedCode]);
    if (!v3Res.ok) {
      return { ok: false, result: v3Res.errorResult! };
    }
    if (v3Res.found) {
      if (v3Res.payload && isMigratedSyncMarker(v3Res.payload)) {
        const legacyIdForCheck =
          options?.preferredMode === 'legacy' && options?.preferredSyncId
            ? options.preferredSyncId
            : await deriveLegacySyncId(normalizedCode);
        return {
          ok: false,
          migratedOldCode: true,
          result: buildMigratedMarkerStopResult([normalizedCode], legacyIdForCheck)
        };
      }
      return {
        ok: true,
        mode: 'v3',
        syncId: v3SyncId,
        found: true,
        payload: v3Res.payload,
        serverUpdatedAt: v3Res.serverUpdatedAt
      };
    }

    const legacySyncId = await deriveLegacySyncId(normalizedCode);
    const legacyRes = await fetchQuickBlobBySyncId(legacySyncId, [normalizedCode]);
    if (!legacyRes.ok) {
      return { ok: false, result: legacyRes.errorResult! };
    }
    if (legacyRes.found) {
      if (legacyRes.payload && isMigratedSyncMarker(legacyRes.payload)) {
        return {
          ok: false,
          migratedOldCode: true,
          result: buildMigratedMarkerStopResult([normalizedCode], legacySyncId)
        };
      }
      return {
        ok: true,
        mode: 'legacy',
        syncId: legacySyncId,
        found: true,
        payload: legacyRes.payload,
        serverUpdatedAt: legacyRes.serverUpdatedAt
      };
    }

    return {
      ok: true,
      mode: 'v3',
      syncId: v3SyncId,
      found: false,
      payload: null,
      serverUpdatedAt: 0
    };
  };

  const encryptSnapshotWithinQuickLimit = async (
    initialSnapshot: CloudSyncSnapshot,
    normalizedCode: string,
    encryptFn: (plainJson: string, rawCode: string) => Promise<string>
  ): Promise<{
    snapshotToUpload: CloudSyncSnapshot;
    encryptedEnvelope: string;
    historyTrimmed?: {
      originalCount: number;
      keptCount: number;
      droppedCount: number;
    };
  }> => {
    let snapshotToUpload: CloudSyncSnapshot = initialSnapshot;
    const originalHistoryCount = snapshotToUpload.playHistory?.musicHistory?.length || 0;
    let historyTrimmed:
      | { originalCount: number; keptCount: number; droppedCount: number }
      | undefined;
    let encryptedEnvelope = await encryptFn(JSON.stringify(snapshotToUpload), normalizedCode);
    for (const limit of [260, 120]) {
      if (new TextEncoder().encode(encryptedEnvelope).length <= QUICK_MAX_PAYLOAD_BYTES) {
        break;
      }
      if (snapshotToUpload.playHistory?.musicHistory) {
        const keptCount = Math.min(limit, snapshotToUpload.playHistory.musicHistory.length);
        if (originalHistoryCount > keptCount) {
          historyTrimmed = {
            originalCount: originalHistoryCount,
            keptCount,
            droppedCount: originalHistoryCount - keptCount
          };
        }
        snapshotToUpload = {
          ...snapshotToUpload,
          playHistory: {
            ...snapshotToUpload.playHistory,
            musicHistory: snapshotToUpload.playHistory.musicHistory.slice(0, limit)
          }
        };
        encryptedEnvelope = await encryptFn(JSON.stringify(snapshotToUpload), normalizedCode);
      }
    }
    return { snapshotToUpload, encryptedEnvelope, historyTrimmed };
  };

  const syncQuickCode = async (
    silent = false,
    strategy?: ConflictResolutionStrategy,
    syncOptions: { approvedDeletionKeys?: ReadonlySet<string> } = {}
  ): Promise<CloudSyncResult> => {
    if (!hasQuickSyncEndpoint.value) {
      return {
        ok: false,
        message: '同步口令服务尚未初始化，请先完成 Supabase 配置或使用离线迁移 / WebDAV'
      };
    }
    const rawCode = config.value.quick.syncCode;
    const check = validateSyncCode(rawCode);
    if (!check.valid) {
      return { ok: false, message: check.reason || '同步口令格式不正确' };
    }

    const normalizedCode = normalizeSyncCode(rawCode);
    if (config.value.quick.syncCode !== normalizedCode) {
      config.value.quick.syncCode = normalizedCode;
      saveConfig();
    }

    const initialV3SyncId = await deriveSyncId(normalizedCode);
    const headers = getSupabaseHeaders();
    const baseUrl = effectiveSupabaseUrl.value;
    let resolvedSyncId = initialV3SyncId;
    let resolvedMode: 'v3' | 'legacy' = 'v3';
    let hasResolved = false;

    interface QuickCommitMeta {
      decision: Extract<SyncDecision, { status: 'upload' }>;
      remoteSnapshot: CloudSyncSnapshot | null;
      snapshotToUpload: CloudSyncSnapshot;
      historyTrimmed?: {
        originalCount: number;
        keptCount: number;
        droppedCount: number;
      };
    }

    return executeQuickSyncWithOptimisticRetry<CloudSyncSnapshot, QuickCommitMeta, CloudSyncResult>({
      syncId: initialV3SyncId,
      fetchRemote: async () => {
        const lookup = await resolveQuickBlobForCode(
          normalizedCode,
          hasResolved ? { preferredSyncId: resolvedSyncId, preferredMode: resolvedMode } : undefined
        );
        if (!lookup.ok) {
          return { ok: false, result: lookup.result };
        }

        hasResolved = true;
        resolvedSyncId = lookup.syncId;
        resolvedMode = lookup.mode;
        migratedOldCodeDetected.value = false;
        quickSyncMode.value = lookup.found ? lookup.mode : 'v3';
        needsSecurityMigration.value = lookup.found && lookup.mode === 'legacy';

        let remoteSnapshot: CloudSyncSnapshot | null = null;
        if (lookup.found && typeof lookup.payload === 'string' && lookup.payload.trim()) {
          try {
            const plainJson = await decryptSyncPayload(lookup.payload, normalizedCode);
            const parsed = JSON.parse(plainJson);
            if (parsed && typeof parsed === 'object') {
              remoteSnapshot = parsed as CloudSyncSnapshot;
            }
          } catch (err: any) {
            return {
              ok: false,
              result: buildClassifiedFailureResult({
                errorCode: 'decrypt',
                rawMessage: err?.message || '解密失败',
                provider: 'quick',
                extraSecrets: [normalizedCode]
              })
            };
          }
        }

        return {
          ok: true,
          found: lookup.found,
          remoteSnapshot,
          serverUpdatedAt: lookup.serverUpdatedAt,
          syncId: lookup.syncId
        };
      },
      prepareAttempt: async ({ remoteSnapshot, serverUpdatedAt, retryAttempt }) => {
        const remoteUpdatedAt =
          serverUpdatedAt ||
          Number(remoteSnapshot?.clientUpdatedAt) ||
          Number(remoteSnapshot?.updatedAt) ||
          0;
        const attemptStrategy = retryAttempt > 0 && !strategy ? 'smart-merge' : strategy;

        const decision = await evaluateAndPrepareSyncWrite(
          'quick',
          remoteSnapshot,
          remoteUpdatedAt,
          silent,
          attemptStrategy,
          { deferApply: true, approvedDeletionKeys: syncOptions.approvedDeletionKeys }
        );

        if (decision.status === 'conflict') {
          return {
            action: 'stop',
            result: {
              ok: false,
              conflict: true,
              syncCode: normalizedCode,
              message: '检测到云端与本机存在并发修改，请在弹窗中选择合并策略'
            }
          };
        }

        if (decision.status === 'pending-deletion-confirm') {
          return {
            action: 'stop',
            result: {
              ok: false,
              pendingDeletionConfirm: true,
              syncCode: normalizedCode,
              message: '检测到来自其他设备的删除操作，待确认后继续同步'
            }
          };
        }

        if (decision.status === 'use-remote-done') {
          const outcome = finalizeApplyOutcomes(decision.applyDiff, decision.backupId);
          const msg = `已以云端版本为准恢复（${outcome.changeSummary} · 历史 ${decision.counts.songsCount} 首 · 喜欢 ${decision.counts.favoritesCount} 首）`;
          saveMeta(msg, '同步口令云', {
            revision: decision.revision,
            remoteUpdatedAt: decision.remoteUpdatedAt,
            localDigest: decision.localDigest
          });
          return {
            action: 'stop',
            result: {
              ok: true,
              message: msg,
              syncCode: normalizedCode,
              ...decision.counts,
              ...outcome
            }
          };
        }

        // 迁移前兼容模式写回旧记录必须仍使用 v2 格式
        const writeEncryptFn =
          resolvedMode === 'legacy' ? encryptSyncPayloadV2 : encryptSyncPayload;
        const { snapshotToUpload, encryptedEnvelope, historyTrimmed } =
          await encryptSnapshotWithinQuickLimit(
            decision.snapshotToUpload,
            normalizedCode,
            writeEncryptFn
          );

        return {
          action: 'upload',
          encryptedEnvelope,
          commitMeta: { decision, remoteSnapshot, snapshotToUpload, historyTrimmed }
        };
      },
      putBlob: async (payload) => {
        const putRes = await nativeAwareRequest({
          url: `${baseUrl}/rest/v1/rpc/put_sync_blob`,
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          timeout: 25000
        });
        return {
          statusCode: putRes.statusCode,
          body: putRes.body
        };
      },
      onCommitSuccess: async (
        putBody,
        { decision, remoteSnapshot, snapshotToUpload, historyTrimmed }
      ) => {
        const reconciled = await reconcileAndApplyAfterUpload({
          localBeforeUpload: decision.localSnapshotBefore,
          uploadedSnapshot: snapshotToUpload,
          snapshotToApply: decision.snapshotToApply ?? null,
          fallbackApplyDiff: decision.applyDiff,
          fallbackCounts: decision.counts,
          backupReason: decision.backupReason,
          backupId: decision.backupId ?? null
        });
        const finalCounts = reconciled.finalCounts;
        const outcome = reconciled.outcome;
        const syncedLocalDigest = reconciled.syncedLocalDigest;
        const uploadedRemoteAt =
          Number(putBody?.updated_at) || snapshotToUpload.clientUpdatedAt || Date.now();
        const actionTip =
          strategy === 'overwrite-remote'
            ? '已以本机版本覆盖云端'
            : remoteSnapshot
              ? '云端智能合并成功'
              : '已安全备份到云端';
        const trimNote = historyTrimmed
          ? `；云端历史已精简为最近 ${historyTrimmed.keptCount} 首（原 ${historyTrimmed.originalCount} 首）`
          : '';
        if (historyTrimmed) {
          lastHistoryTrimNotice.value = {
            ...historyTrimmed,
            at: Date.now()
          };
        }
        const msg = `${actionTip}（v${snapshotToUpload.revision} · ${outcome.changeSummary} · 历史 ${finalCounts.songsCount} 首 · 喜欢 ${finalCounts.favoritesCount} 首${trimNote}）`;
        saveMeta(msg, '同步口令云', {
          revision: snapshotToUpload.revision,
          remoteUpdatedAt: uploadedRemoteAt,
          localDigest: syncedLocalDigest
        });
        return {
          ok: true,
          message: msg,
          syncCode: normalizedCode,
          ...finalCounts,
          ...outcome,
          ...(historyTrimmed ? { historyTrimmed } : {})
        };
      },
      onHttpError: (statusCode, rawBody) =>
        buildClassifiedFailureResult({
          statusCode,
          rawMessage: extractBodyErrorText(rawBody) || `HTTP ${statusCode}`,
          provider: 'quick'
        }),
      onRejectedError: (errorCode) =>
        buildClassifiedFailureResult({
          errorCode,
          rawMessage: `云端写入被拒绝（${errorCode || '未知错误'}）`,
          provider: 'quick'
        }),
      onConflictExhausted: (retries) =>
        buildClassifiedFailureResult({
          errorCode: 'conflict',
          statusCode: 409,
          rawMessage: `检测到多台设备同时写入冲突（已自动重试 ${retries} 次仍未成功）`,
          provider: 'quick',
          fallbackMessage: `同步冲突：检测到多台设备同时写入（已自动重试 ${retries} 次仍未成功），请稍后再试`
        })
    });
  };

  /**
   * 面向普通用户的一键开启/恢复同步口令入口
   * - 新建/更换口令仅允许系统自动生成的 80 位高强度口令；
   * - 手动输入只用于恢复已有云端口令（同时探测 v3 与旧版 SHA-256 syncId；若已迁移则立即停止）。
   */
  const enableQuickSyncWithCode = async (
    rawCode?: string,
    options?: { isManualRestore?: boolean; confirmCreateNew?: boolean }
  ): Promise<CloudSyncResult> => {
    const hasManualInput = Boolean(rawCode?.trim());
    const code = hasManualInput ? normalizeSyncCode(rawCode!) : generateFriendlySyncCode();
    const check = validateSyncCode(code);
    if (!check.valid) {
      return { ok: false, message: check.reason || '同步口令至少需要 10 位字符' };
    }

    let resolvedInitialMode: 'v3' | 'legacy' = 'v3';
    if (hasManualInput) {
      if (!hasQuickSyncEndpoint.value) {
        return buildClassifiedFailureResult({
          errorCode: 'unsupported_url',
          rawMessage: '同步口令服务尚未初始化，请先完成 Supabase URL 与 Key 配置',
          provider: 'quick',
          extraSecrets: [code]
        });
      }
      if (isOfflineRightNow()) {
        return buildClassifiedFailureResult({
          errorCode: 'network',
          rawMessage: '当前处于离线状态，无法验证云端是否存在该口令数据',
          provider: 'quick',
          extraSecrets: [code]
        });
      }
      const hostCheck = await syncNativeAllowedHosts({ interactive: true, provider: 'quick' });
      if (!hostCheck.ok) {
        return {
          ok: false,
          pendingHostConfirm: true,
          syncCode: code,
          message: '已取消放行自建同步服务器，当前地址保持未授权'
        };
      }
      testing.value = true;
      try {
        const lookup = await resolveQuickBlobForCode(code);
        if (!lookup.ok) {
          return lookup.result;
        }
        const hasRemoteData = Boolean(lookup.found && lookup.payload && lookup.payload.trim());
        if (!hasRemoteData) {
          if (options?.confirmCreateNew) {
            return {
              ok: false,
              message: '新建云同步仅支持系统自动生成的 80 位高强度口令，请在页面点击「一键生成我的同步口令并开启」'
            };
          }
          return {
            ok: false,
            needsEmptyCloudConfirm: true,
            syncCode: code,
            message: '云端没有这个口令的数据，请检查是否输错'
          };
        }
        resolvedInitialMode = lookup.mode;
      } catch (err: any) {
        return buildClassifiedFailureResult({
          rawMessage: err?.message || err || '网络异常',
          provider: 'quick',
          extraSecrets: [code]
        });
      } finally {
        testing.value = false;
      }
    }

    const codeChanged = config.value.quick.syncCode !== code;
    const nextConfig = structuredCloneCompat({
      ...config.value,
      provider: 'quick' as const,
      quick: {
        ...config.value.quick,
        syncCode: code
      }
    });
    const persisted = await persistSwitchedSyncCodeAsync({
      newCode: code,
      config: nextConfig,
      ...configStorageOptions()
    });
    if (!persisted) {
      return {
        ok: false,
        syncCode: code,
        message: '未能将同步口令写入系统安全存储，为避免丢失口令已中止切换'
      };
    }
    config.value.provider = 'quick';
    config.value.quick.syncCode = code;
    migratedOldCodeDetected.value = false;
    quickSyncMode.value = resolvedInitialMode;
    needsSecurityMigration.value = hasManualInput && resolvedInitialMode === 'legacy';

    if (codeChanged) {
      lastSyncedRevision.value = 0;
      lastRemoteUpdatedAt.value = 0;
      lastSyncedLocalDigest.value = '';
      pendingConflict.value = null;
    }

    const res = await syncNow(false);
    await clearPendingMigrationIfRestoredCode(code, Boolean(res.ok));
    return { ...res, syncCode: code };
  };

  /**
   * 安全升级迁移（第 1 项，崩溃安全可断点恢复）：
   * 1. 写任何云端记录前，先复用或生成 80 位新口令并按现有口令同等的保护方式持久化为“待迁移”状态；
   * 2. 若新 v3 记录已存在则按其 updated_at 做 CAS（不固定从 0 开始），写入后回读解密确认；
   * 3. 用 CAS 将旧版记录原子覆盖为空的“已迁移”标记；若标记写入结果不明（如断网/异常），自动回查旧标记与新记录解密状态；
   * 4. 云端确认成功后先切换并持久化新口令，再应用本机数据；任何失败路径均保留并向用户返回新口令。
   */
  const migrateQuickSyncCodeToV3 = async (
    options?: {
      approvedDeletionKeys?: ReadonlySet<string>;
      webNewCodeConfirmed?: boolean;
      preferredNewCode?: string;
      abandonMismatchedPending?: boolean;
    }
  ): Promise<CloudSyncResult> => {
    if (syncing.value) {
      return { ok: false, busy: true, message: '正在同步中，请稍候后再执行安全升级' };
    }
    if (config.value.provider !== 'quick' || !hasQuickSyncEndpoint.value) {
      return { ok: false, message: '请先启用一键口令云同步' };
    }
    const rawOldCode = config.value.quick.syncCode;
    const oldCheck = validateSyncCode(rawOldCode);
    if (!oldCheck.valid) {
      return { ok: false, message: oldCheck.reason || '当前旧口令无效，无法升级' };
    }

    const oldCode = normalizeSyncCode(rawOldCode);
    const oldSyncId = await deriveLegacySyncId(oldCode);
    currentLegacySyncId.value = oldSyncId;

    const hydratedPending = await hydratePendingMigrationStateAsync({
      rawMetaJson: (() => {
        try {
          return localStorage.getItem(PENDING_MIGRATION_META_KEY);
        } catch {
          return null;
        }
      })(),
      isNativeEnv: hasNativeSecretStore(),
      secretStore: nativeSecretStore,
      inMemoryCode: pendingMigrationCode.value
    });
    if (hydratedPending.newCode) {
      pendingMigrationCode.value = hydratedPending.newCode;
    }
    pendingMigrationMeta.value = hydratedPending.meta;

    const priorPendingCode = String(pendingMigrationCode.value || '').trim();
    let ownership = resolvePendingMigrationOwnership({
      pendingCode: pendingMigrationCode.value,
      pendingMeta: pendingMigrationMeta.value,
      currentOldSyncId: oldSyncId
    });
    if (ownership === 'mismatch' && options?.abandonMismatchedPending !== true) {
      return {
        ok: false,
        migrated: false,
        pendingMigrationMismatch: true,
        pendingMigrationCode: pendingMigrationCode.value,
        message: pendingMigrationMeta.value?.oldSyncId
          ? '本设备已保存另一个旧口令尚未完成的待迁移新口令，无法复用或覆盖。请先切回原旧口令完成升级，或在确认保存并放弃原待迁移口令后再继续。'
          : '本设备存在缺少来源绑定信息的待迁移新口令，为防止数据串号已中止升级。请先复制保存该待迁移口令，确认放弃后再继续。'
      };
    }
    if (ownership === 'mismatch' && options?.abandonMismatchedPending === true) {
      await clearAllPendingMigrationRefsAndStorage();
      ownership = 'none';
    }

    if (isOfflineRightNow()) {
      applyFailureEvent({ type: 'offline' });
      return {
        ok: false,
        waitingForNetwork: true,
        ...(ownership === 'match' && pendingMigrationCode.value
          ? { syncCode: pendingMigrationCode.value, pendingMigrationCode: pendingMigrationCode.value }
          : {}),
        message: '等待联网 · 请联网后再升级迁移同步口令'
      };
    }
    const hostCheck = await syncNativeAllowedHosts({ interactive: true, provider: 'quick' });
    if (!hostCheck.ok) {
      return {
        ok: false,
        pendingHostConfirm: true,
        ...(ownership === 'match' && pendingMigrationCode.value
          ? { syncCode: pendingMigrationCode.value, pendingMigrationCode: pendingMigrationCode.value }
          : {}),
        message: '已取消放行自建同步服务器，当前未执行迁移'
      };
    }

    const matchedPendingCode = ownership === 'match' ? priorPendingCode : '';
    const isPriorPendingCode = (code?: string) =>
      Boolean(priorPendingCode && normalizeSyncCode(code || '') === normalizeSyncCode(priorPendingCode));
    const safePreferredOption =
      options?.preferredNewCode?.trim() && !isPriorPendingCode(options.preferredNewCode)
        ? options.preferredNewCode.trim()
        : '';
    const usableWebDraft =
      webDraftMigrationCode.value && !isPriorPendingCode(webDraftMigrationCode.value)
        ? webDraftMigrationCode.value
        : '';
    const candidateCode =
      matchedPendingCode || safePreferredOption || usableWebDraft || generateFriendlySyncCode();
    const requiresWebBackupConfirm = !hasNativeSecretStore();
    const isConfirmedForCandidate =
      Boolean(options?.webNewCodeConfirmed) ||
      (Boolean(webConfirmedMigrationCode.value) &&
        webConfirmedMigrationCode.value === candidateCode);
    if (requiresWebBackupConfirm && !isConfirmedForCandidate) {
      webDraftMigrationCode.value = candidateCode;
      return {
        ok: false,
        migrated: false,
        needsWebCodeBackupConfirm: true,
        syncCode: candidateCode,
        ...(matchedPendingCode ? { pendingMigrationCode: matchedPendingCode } : {}),
        message: '写云端前请先抄写或复制并确认已保存下方新口令'
      };
    }
    if (requiresWebBackupConfirm && isConfirmedForCandidate) {
      webConfirmedMigrationCode.value = candidateCode;
    }

    syncing.value = true;
    let activeNewCode = ownership === 'match' ? pendingMigrationCode.value : '';
    try {
      const headers = getSupabaseHeaders();
      const baseUrl = effectiveSupabaseUrl.value;
      let localBeforeMerge: CloudSyncSnapshot | null = null;
      let latestTrimmed:
        | { originalCount: number; keptCount: number; droppedCount: number }
        | undefined;

      const secretsList = () =>
        Array.from(
          new Set(
            [oldCode, activeNewCode, ...getActiveSecretsList()].filter(
              (v): v is string => typeof v === 'string' && v.trim().length > 0
            )
          )
        );

      interface MigrationLocalApplySummary {
        finalCounts: { songsCount: number; favoritesCount: number; totalSeconds: number };
        outcome: { changeSummary: string; addedCount: number; deletedCount: number; undoBackupId?: string };
        finalSnapshot: CloudSyncSnapshot;
      }

      const migRun = await runCrashSafeQuickSyncMigration<
        CloudSyncSnapshot,
        MigrationLocalApplySummary
      >({
        oldSyncId,
        generateNewCode: () => generateFriendlySyncCode(),
        preferredNewCode: candidateCode,
        abandonMismatchedPending: Boolean(options?.abandonMismatchedPending),
        requireNewCodeBackupConfirm: requiresWebBackupConfirm,
        isNewCodeBackupConfirmed: (targetCode) =>
          Boolean(options?.webNewCodeConfirmed && targetCode === candidateCode) ||
          webConfirmedMigrationCode.value === targetCode,
        deriveNewSyncId: (code) => deriveSyncId(code),
        loadPendingMigration: async () =>
          hydratePendingMigrationStateAsync({
            rawMetaJson: (() => {
              try {
                return localStorage.getItem(PENDING_MIGRATION_META_KEY);
              } catch {
                return null;
              }
            })(),
            isNativeEnv: hasNativeSecretStore(),
            secretStore: nativeSecretStore,
            inMemoryCode: pendingMigrationCode.value
          }),
        savePendingMigration: async (newCode, pendingMeta) => {
          const saved = await persistPendingMigrationCodeAsync({
            newCode,
            meta: pendingMeta,
            isNativeEnv: hasNativeSecretStore(),
            secretStore: nativeSecretStore,
            writeMetaStorage: (metaJson) => {
              localStorage.setItem(PENDING_MIGRATION_META_KEY, metaJson);
            }
          });
          if (saved) {
            activeNewCode = newCode;
            pendingMigrationCode.value = newCode;
            pendingMigrationMeta.value = pendingMeta;
            lastMigrationNewCode.value = newCode;
          }
          return saved;
        },
        clearPendingMigration: async () => {
          await clearPendingMigrationStateAsync({
            isNativeEnv: hasNativeSecretStore(),
            secretStore: nativeSecretStore,
            removeMetaStorage: () => {
              localStorage.removeItem(PENDING_MIGRATION_META_KEY);
            }
          });
          pendingMigrationCode.value = '';
          pendingMigrationMeta.value = null;
        },
        decryptOld: (payload) => decryptSyncPayload(payload, oldCode),
        buildMigratedSnapshot: async (oldSnap, existingNewSnap) => {
          localBeforeMerge = await buildLocalSnapshot();
          const mergedOld = smartMergeCloudSnapshots(localBeforeMerge, oldSnap);
          return existingNewSnap
            ? smartMergeCloudSnapshots(mergedOld, existingNewSnap)
            : mergedOld;
        },
        beforeCloudWrite: async ({ oldSnapshot, mergedSnapshot, oldServerUpdatedAt }) => {
          const baseLocal = localBeforeMerge || (await buildLocalSnapshot());
          const applyDiff = computeSyncApplyDiff(baseLocal, mergedSnapshot);
          const confirmCheck = evaluateDeletionConfirmation(
            applyDiff,
            options?.approvedDeletionKeys
          );
          if (confirmCheck.needsConfirmation) {
            pendingRemoteDeletion.value = {
              provider: 'quick',
              action: 'migrate',
              strategy: 'smart-merge',
              localSnapshot: baseLocal,
              remoteSnapshot: oldSnapshot,
              targetSnapshot: mergedSnapshot,
              remoteUpdatedAt: oldServerUpdatedAt,
              diff: applyDiff,
              modalOpen: true,
              remoteDeviceName: oldSnapshot.deviceName || '其他设备',
              maxRemoteTombstoneTs: getMaxTombstoneTimestamp(oldSnapshot.tombstones)
            };
            return {
              allow: false,
              pendingDeletionConfirm: true,
              message: '检测到旧口令云端记录包含删除操作，待确认后再执行升级迁移'
            };
          }
          return { allow: true };
        },
        encryptNew: async (snap, newCode) => {
          activeNewCode = newCode;
          const encRes = await encryptSnapshotWithinQuickLimit(
            snap,
            newCode,
            encryptSyncPayload
          );
          latestTrimmed = encRes.historyTrimmed;
          return encRes.encryptedEnvelope;
        },
        decryptNew: (payload, newCode) => decryptSyncPayload(payload, newCode),
        isMigratedMarker: isMigratedSyncMarker,
        createMigratedMarker: () => createMigratedSyncMarker(),
        getBlob: async (targetSyncId) => {
          const res = await fetchQuickBlobBySyncId(targetSyncId, secretsList());
          return {
            ok: res.ok,
            found: res.found,
            payload: res.payload,
            serverUpdatedAt: res.serverUpdatedAt,
            statusCode: res.statusCode,
            message: res.errorResult?.message
          };
        },
        putBlob: async (payload) => {
          const putRes = await nativeAwareRequest({
            url: `${baseUrl}/rest/v1/rpc/put_sync_blob`,
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            timeout: 25000
          });
          return { statusCode: putRes.statusCode, body: putRes.body };
        },
        persistSwitchedCode: async (newCode) => {
          const nextConfig = structuredCloneCompat({
            ...config.value,
            provider: 'quick' as const,
            quick: {
              ...config.value.quick,
              syncCode: newCode
            }
          });
          const saved = await persistSwitchedSyncCodeAsync({
            newCode,
            config: nextConfig,
            ...configStorageOptions()
          });
          if (!saved) {
            return false;
          }
          activeNewCode = newCode;
          config.value.provider = 'quick';
          config.value.quick.syncCode = newCode;
          quickSyncMode.value = 'v3';
          needsSecurityMigration.value = false;
          migratedOldCodeDetected.value = false;
          pendingConflict.value = null;
          pendingRemoteDeletion.value = null;
          lastMigrationNewCode.value = newCode;
          return true;
        },
        applyLocalSnapshot: async (finalSnapshot, migRes) => {
          const fallbackBefore = localBeforeMerge || (await buildLocalSnapshot());
          const fallbackDiff = computeSyncApplyDiff(fallbackBefore, finalSnapshot);
          const fallbackCounts = {
            songsCount: finalSnapshot.playHistory?.musicHistory?.length || 0,
            favoritesCount: finalSnapshot.favoriteList?.length || 0,
            totalSeconds: finalSnapshot.listeningStats?.totalSeconds || 0
          };
          const reconciled = await reconcileAndApplyAfterUpload({
            localBeforeUpload: localBeforeMerge,
            uploadedSnapshot: finalSnapshot,
            snapshotToApply: finalSnapshot,
            fallbackApplyDiff: fallbackDiff,
            fallbackCounts,
            backupReason: 'before-merge'
          });
          const finalCounts = reconciled.finalCounts;

          if (latestTrimmed) {
            lastHistoryTrimNotice.value = {
              ...latestTrimmed,
              at: Date.now()
            };
          }

          const syncedLocalDigest = reconciled.syncedLocalDigest;
          const msg = `已升级至高强度 v3 新口令（v${finalSnapshot.revision} · 历史 ${finalCounts.songsCount} 首 · 喜欢 ${finalCounts.favoritesCount} 首）`;
          saveMeta(msg, '同步口令云', {
            revision: finalSnapshot.revision,
            remoteUpdatedAt: migRes.newUpdatedAt || finalSnapshot.clientUpdatedAt || Date.now(),
            localDigest: syncedLocalDigest
          });
          applyFailureEvent({ type: 'success' });
          return { finalCounts, outcome: reconciled.outcome, finalSnapshot };
        }
      });

      if (!migRun.ok) {
        if (migRun.alreadyMigrated) {
          lastMigrationNewCode.value = '';
          return buildMigratedMarkerStopResult([oldCode], oldSyncId);
        }
        if (migRun.pendingMigrationMismatch) {
          return {
            ok: false,
            migrated: false,
            pendingMigrationMismatch: true,
            ...(migRun.pendingMigrationCode ? { pendingMigrationCode: migRun.pendingMigrationCode } : {}),
            message:
              migRun.message ||
              '本设备已保存另一个旧口令的待迁移新口令，无法复用或覆盖'
          };
        }
        if (migRun.needsWebCodeBackupConfirm) {
          return {
            ok: false,
            migrated: false,
            needsWebCodeBackupConfirm: true,
            ...(migRun.syncCode ? { syncCode: migRun.syncCode } : {}),
            ...(migRun.pendingMigrationCode
              ? { pendingMigrationCode: migRun.pendingMigrationCode }
              : {}),
            message: migRun.message || '写云端前请先抄写或复制并确认已保存下方新口令'
          };
        }
        if (migRun.pendingDeletionConfirm) {
          if (!migRun.syncCode && !migRun.pendingMigrationCode) {
            lastMigrationNewCode.value = '';
          }
          return {
            ok: false,
            migrated: false,
            pendingDeletionConfirm: true,
            ...(migRun.syncCode ? { syncCode: migRun.syncCode } : {}),
            ...(migRun.pendingMigrationCode ? { pendingMigrationCode: migRun.pendingMigrationCode } : {}),
            message: migRun.message || '检测到待确认的远端删除操作，当前未执行迁移'
          };
        }
        const exposedCode = migRun.syncCode || migRun.pendingMigrationCode || activeNewCode || undefined;
        if (exposedCode) {
          lastMigrationNewCode.value = exposedCode;
        }
        const rawErr = redactSyncSecrets(
          migRun.message || '升级迁移失败',
          secretsList()
        );
        const errInfo = classifyCloudSyncError({
          statusCode: migRun.statusCode,
          errorCode: migRun.errorCode,
          rawMessage: rawErr,
          provider: 'quick',
          isNativeEnv: isAndroid(),
          activeSecrets: secretsList()
        });
        if (migRun.serverSchemaOutdated) {
          errInfo.title = '服务端 SQL 需要先升级';
          errInfo.reason =
            '当前 Supabase 的 put_sync_blob 尚未支持原子 CAS 比较（p_expected_updated_at），已安全中止升级，旧数据保持原样。';
          errInfo.actionHint =
            '请在 Supabase SQL Editor 中执行仓库最新的 sync-server/supabase/schema.sql 后，再点击一键升级。';
        } else if (migRun.localApplyFailed) {
          errInfo.title = '新口令已生效 · 本机数据应用异常';
          errInfo.reason = `云端已升级并切换至新口令，但写入本机数据失败：${rawErr}`;
          errInfo.actionHint = '请先复制保存下方新口令；新口令已在本地生效，稍后点击「立即同步」即可补全本机数据。';
        }
        return {
          ok: false,
          migrated: migRun.migrated,
          localApplyFailed: migRun.localApplyFailed,
          serverSchemaOutdated: Boolean(migRun.serverSchemaOutdated),
          ...(exposedCode ? { syncCode: exposedCode } : {}),
          ...(migRun.pendingMigrationCode ? { pendingMigrationCode: migRun.pendingMigrationCode } : {}),
          message: migRun.localApplyFailed ? errInfo.reason : rawErr,
          errorInfo: errInfo
        };
      }

      const applied = migRun.applyResult!;
      const finalCounts = applied.finalCounts;
      const finalSnapshot = applied.finalSnapshot;
      const outcome = applied.outcome;
      lastMigrationNewCode.value = '';
      webConfirmedMigrationCode.value = '';
      webDraftMigrationCode.value = '';
      const msg = `已升级至高强度 v3 新口令（v${finalSnapshot.revision} · ${outcome.changeSummary} · 历史 ${finalCounts.songsCount} 首 · 喜欢 ${finalCounts.favoritesCount} 首）`;
      return {
        ok: true,
        migrated: true,
        recoveredFromMarker: migRun.recoveredFromMarker,
        syncCode: migRun.syncCode!,
        message: msg,
        ...finalCounts,
        ...outcome,
        ...(latestTrimmed ? { historyTrimmed: latestTrimmed } : {})
      };
    } catch (err: any) {
      const secrets = Array.from(
        new Set(
          [oldCode, activeNewCode, ...getActiveSecretsList()].filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0
          )
        )
      );
      const rawErr = redactSyncSecrets(err?.message || err || '安全升级异常', secrets);
      const errInfo = classifyCloudSyncError({
        rawMessage: rawErr,
        provider: 'quick',
        isNativeEnv: isAndroid(),
        activeSecrets: secrets
      });
      const fallbackCode =
        ownership === 'match'
          ? pendingMigrationCode.value || activeNewCode || ''
          : activeNewCode || '';
      if (fallbackCode) {
        lastMigrationNewCode.value = fallbackCode;
      }
      return {
        ok: false,
        migrated: false,
        ...(fallbackCode ? { syncCode: fallbackCode, pendingMigrationCode: fallbackCode } : {}),
        message: `安全升级失败：${errInfo.reason}`,
        errorInfo: errInfo
      };
    } finally {
      syncing.value = false;
    }
  };

  const disconnectQuickSync = (options?: { clearPendingMigration?: boolean }) => {
    config.value.quick.syncCode = '';
    lastSyncedRevision.value = 0;
    lastRemoteUpdatedAt.value = 0;
    lastSyncedLocalDigest.value = '';
    pendingConflict.value = null;
    pendingRemoteDeletion.value = null;
    quickSyncMode.value = '';
    needsSecurityMigration.value = false;
    migratedOldCodeDetected.value = false;
    if (hasNativeSecretStore()) {
      void nativeSecureRemoveSecretAsync(SECRET_KEY_QUICK_SYNC_CODE);
    }
    if (options?.clearPendingMigration === true) {
      clearPendingMigrationState({
        isNativeEnv: hasNativeSecretStore(),
        secretStore: nativeSecretStore,
        removeMetaStorage: () => {
          localStorage.removeItem(PENDING_MIGRATION_META_KEY);
        }
      });
      if (hasNativeSecretStore()) {
        void clearPendingMigrationStateAsync({
          isNativeEnv: true,
          secretStore: nativeSecretStore,
          removeMetaStorage: () => {
            localStorage.removeItem(PENDING_MIGRATION_META_KEY);
          }
        });
      }
      pendingMigrationCode.value = '';
      pendingMigrationMeta.value = null;
      lastMigrationNewCode.value = '';
    }
    webConfirmedMigrationCode.value = '';
    webDraftMigrationCode.value = '';
    applyFailureEvent({ type: 'success' });
    saveConfig();
  };

  // ==================== 极客方案 A：WebDAV ====================

  const getWebdavAuthHeaders = () => {
    const { username, password } = config.value.webdav;
    return {
      Authorization: `Basic ${toBase64Utf8(`${username.trim()}:${password.trim()}`)}`
    };
  };

  const testWebdavConnection = async (): Promise<CloudSyncResult> => {
    const w = config.value.webdav;
    if (!w.serverUrl.trim() || !w.username.trim() || !w.password.trim()) {
      return { ok: false, message: '请先填写 WebDAV 服务器地址、账号和应用密码' };
    }
    const urlCheck = validateSyncHttpsServerUrl(w.serverUrl, 'WebDAV 服务器地址');
    if (!urlCheck.ok) {
      return buildClassifiedFailureResult({
        errorCode: 'unsupported_url',
        rawMessage: urlCheck.reason,
        provider: 'webdav'
      });
    }
    const hostCheck = await syncNativeAllowedHosts({ interactive: true, provider: 'webdav' });
    if (!hostCheck.ok) {
      if (hostCheck.errorMessage && hostCheck.status === 'rejected' && hostCheck.pendingHosts.length === 0) {
        return buildClassifiedFailureResult({
          errorCode: 'unsupported_url',
          rawMessage: hostCheck.errorMessage,
          provider: 'webdav'
        });
      }
      return {
        ok: false,
        pendingHostConfirm: true,
        message: '已取消放行自建 WebDAV 服务器，请确认地址可信后再测试连接'
      };
    }
    testing.value = true;
    try {
      const { base } = normalizeWebdavUrls(w);
      const resp = await nativeAwareRequest({
        url: `${base}/`,
        method: 'PROPFIND',
        headers: {
          ...getWebdavAuthHeaders(),
          Depth: '0',
          'Content-Type': 'application/xml; charset=utf-8'
        },
        body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>',
        timeout: 15000
      });

      if ([200, 204, 207, 301, 302, 405].includes(resp.statusCode)) {
        return { ok: true, message: 'WebDAV 连接成功！账号密码验证通过' };
      }
      if (resp.statusCode === 401 || resp.statusCode === 403) {
        return buildClassifiedFailureResult({
          statusCode: resp.statusCode,
          rawMessage: extractBodyErrorText(resp.body) || `HTTP ${resp.statusCode}`,
          provider: 'webdav'
        });
      }
      return buildClassifiedFailureResult({
        statusCode: resp.statusCode,
        rawMessage: extractBodyErrorText(resp.body) || `HTTP ${resp.statusCode}`,
        provider: 'webdav'
      });
    } catch (err: any) {
      return buildClassifiedFailureResult({
        rawMessage: err?.message || err || '网络异常',
        provider: 'webdav'
      });
    } finally {
      testing.value = false;
    }
  };

  const syncWebdav = async (
    silent = false,
    strategy?: ConflictResolutionStrategy,
    syncOptions: { approvedDeletionKeys?: ReadonlySet<string> } = {}
  ): Promise<CloudSyncResult> => {
    const w = config.value.webdav;
    if (!isWebdavConfigured.value) {
      return { ok: false, message: '请先填写完整的 WebDAV 配置' };
    }
    const urlCheck = validateSyncHttpsServerUrl(w.serverUrl, 'WebDAV 服务器地址');
    if (!urlCheck.ok) {
      return buildClassifiedFailureResult({
        errorCode: 'unsupported_url',
        rawMessage: urlCheck.reason,
        provider: 'webdav'
      });
    }
    const authHeaders = getWebdavAuthHeaders();
    const { base, cleanFolder, fileUrl } = normalizeWebdavUrls(w);

    if (cleanFolder) {
      const segments = cleanFolder.split('/');
      let cur = base;
      for (const seg of segments) {
        cur = `${cur}/${seg}`;
        const mkRes = await nativeAwareRequest({
          url: cur,
          method: 'MKCOL',
          headers: authHeaders,
          timeout: 12000
        });
        if (mkRes.statusCode === 401 || mkRes.statusCode === 403) {
          return buildClassifiedFailureResult({
            statusCode: mkRes.statusCode,
            rawMessage: extractBodyErrorText(mkRes.body) || `MKCOL HTTP ${mkRes.statusCode}`,
            provider: 'webdav'
          });
        }
      }
    }

    let remoteSnapshot: CloudSyncSnapshot | null = null;
    const getRes = await nativeAwareRequest({
      url: fileUrl,
      method: 'GET',
      headers: {
        ...authHeaders,
        Accept: 'application/json'
      },
      timeout: 20000
    });

    const parsedGet = parseRemoteSyncJsonSnapshotResponse({
      provider: 'webdav',
      statusCode: getRes.statusCode,
      body: getRes.body,
      allow404Empty: true,
      errorText: extractBodyErrorText(getRes.body)
    });
    if (!parsedGet.ok) {
      return buildClassifiedFailureResult({
        statusCode: parsedGet.statusCode,
        errorCode: parsedGet.errorCode,
        rawMessage: parsedGet.rawMessage,
        provider: 'webdav'
      });
    }
    remoteSnapshot = parsedGet.snapshot as CloudSyncSnapshot | null;

    const parsedLastMod = Date.parse(getRes.headers['last-modified'] || '');
    const remoteUpdatedAt =
      (Number.isFinite(parsedLastMod) ? parsedLastMod : 0) ||
      Number(remoteSnapshot?.clientUpdatedAt) ||
      Number(remoteSnapshot?.updatedAt) ||
      0;

    const decision = await evaluateAndPrepareSyncWrite(
      'webdav',
      remoteSnapshot,
      remoteUpdatedAt,
      silent,
      strategy,
      { deferApply: true, approvedDeletionKeys: syncOptions.approvedDeletionKeys }
    );

    if (decision.status === 'conflict') {
      return {
        ok: false,
        conflict: true,
        message: '检测到 WebDAV 云端与本机存在并发修改，请在弹窗中选择合并策略'
      };
    }

    if (decision.status === 'pending-deletion-confirm') {
      return {
        ok: false,
        pendingDeletionConfirm: true,
        message: '检测到来自其他设备的删除操作，待确认后继续同步'
      };
    }

    if (decision.status === 'use-remote-done') {
      const outcome = finalizeApplyOutcomes(decision.applyDiff, decision.backupId);
      const msg = `已以 WebDAV 云端版本为准恢复（${outcome.changeSummary} · 历史 ${decision.counts.songsCount} 首 · 喜欢 ${decision.counts.favoritesCount} 首）`;
      saveMeta(msg, 'WebDAV', {
        revision: decision.revision,
        remoteUpdatedAt: decision.remoteUpdatedAt,
        localDigest: decision.localDigest
      });
      return { ok: true, message: msg, ...decision.counts, ...outcome };
    }

    const snapshotToUpload = decision.snapshotToUpload;
    const putRes = await nativeAwareRequest({
      url: fileUrl,
      method: 'PUT',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: JSON.stringify(snapshotToUpload),
      timeout: 25000
    });

    if (![200, 201, 204].includes(putRes.statusCode)) {
      return buildClassifiedFailureResult({
        statusCode: putRes.statusCode,
        rawMessage: extractBodyErrorText(putRes.body) || `PUT HTTP ${putRes.statusCode}`,
        provider: 'webdav'
      });
    }

    const reconciled = await reconcileAndApplyAfterUpload({
      localBeforeUpload: decision.localSnapshotBefore,
      uploadedSnapshot: snapshotToUpload,
      snapshotToApply: decision.snapshotToApply ?? null,
      fallbackApplyDiff: decision.applyDiff,
      fallbackCounts: decision.counts,
      backupReason: decision.backupReason,
      backupId: decision.backupId ?? null
    });
    const outcome = reconciled.outcome;
    const syncedLocalDigest = reconciled.syncedLocalDigest;
    const uploadedLastMod = Date.parse(putRes.headers['last-modified'] || '');
    const uploadedRemoteAt =
      (Number.isFinite(uploadedLastMod) ? uploadedLastMod : 0) ||
      snapshotToUpload.clientUpdatedAt ||
      Date.now();
    const msg = `WebDAV 同步完成（v${snapshotToUpload.revision} · ${outcome.changeSummary} · 历史 ${reconciled.finalCounts.songsCount} 首 · 喜欢 ${reconciled.finalCounts.favoritesCount} 首）`;
    saveMeta(msg, 'WebDAV', {
      revision: snapshotToUpload.revision,
      remoteUpdatedAt: uploadedRemoteAt,
      localDigest: syncedLocalDigest
    });
    return { ok: true, message: msg, ...reconciled.finalCounts, ...outcome };
  };

  // ==================== 极客方案 B：GitHub 私有 Gist ====================

  const getGithubHeaders = () => ({
    Authorization: `Bearer ${config.value.github.token.trim()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  });

  const testGithubConnection = async (): Promise<CloudSyncResult> => {
    if (!config.value.github.token.trim()) {
      return { ok: false, message: '请先填写 GitHub Personal Access Token（勾选 gist 权限）' };
    }
    await syncNativeAllowedHosts({ interactive: true, provider: 'github' });
    testing.value = true;
    try {
      const resp = await nativeAwareRequest({
        url: 'https://api.github.com/user',
        method: 'GET',
        headers: getGithubHeaders(),
        timeout: 15000
      });
      if (resp.statusCode === 200) {
        const user = parseJsonBody(resp.body);
        const login = user?.login || 'GitHub 用户';
        return { ok: true, message: `GitHub 连接成功！当前账号：@${login}` };
      }
      return buildClassifiedFailureResult({
        statusCode: resp.statusCode,
        rawMessage: extractBodyErrorText(resp.body) || `HTTP ${resp.statusCode}`,
        provider: 'github'
      });
    } catch (err: any) {
      return buildClassifiedFailureResult({
        rawMessage: err?.message || err || '网络异常',
        provider: 'github'
      });
    } finally {
      testing.value = false;
    }
  };

  const syncGithubGist = async (
    silent = false,
    strategy?: ConflictResolutionStrategy,
    syncOptions: { approvedDeletionKeys?: ReadonlySet<string> } = {}
  ): Promise<CloudSyncResult> => {
    if (!isGithubConfigured.value) {
      return { ok: false, message: '请先填写 GitHub Token' };
    }
    const headers = getGithubHeaders();
    let gistId = config.value.github.gistId.trim();
    let gistObj: any = null;

    if (gistId) {
      const res = await nativeAwareRequest({
        url: `https://api.github.com/gists/${encodeURIComponent(gistId)}`,
        method: 'GET',
        headers,
        timeout: 20000
      });
      if (res.statusCode === 200) {
        gistObj = parseJsonBody(res.body);
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        return buildClassifiedFailureResult({
          statusCode: res.statusCode,
          rawMessage: extractBodyErrorText(res.body) || `GET Gist HTTP ${res.statusCode}`,
          provider: 'github'
        });
      } else if (res.statusCode === 404) {
        gistId = '';
      } else {
        return buildClassifiedFailureResult({
          statusCode: res.statusCode,
          rawMessage: extractBodyErrorText(res.body) || `GET Gist HTTP ${res.statusCode}`,
          provider: 'github'
        });
      }
    }

    if (!gistObj) {
      const listRes = await nativeAwareRequest({
        url: 'https://api.github.com/gists?per_page=30',
        method: 'GET',
        headers,
        timeout: 20000
      });
      if (listRes.statusCode === 401 || listRes.statusCode === 403) {
        return buildClassifiedFailureResult({
          statusCode: listRes.statusCode,
          rawMessage: extractBodyErrorText(listRes.body) || `List Gist HTTP ${listRes.statusCode}`,
          provider: 'github'
        });
      }
      if (listRes.statusCode === 200) {
        const list = parseJsonBody(listRes.body);
        if (Array.isArray(list)) {
          const matched = list.find((g: any) => g?.files && g.files[GIST_FILENAME]);
          if (matched?.id) {
            gistId = String(matched.id);
            const detailRes = await nativeAwareRequest({
              url: `https://api.github.com/gists/${encodeURIComponent(gistId)}`,
              method: 'GET',
              headers,
              timeout: 20000
            });
            if (detailRes.statusCode === 200) {
              gistObj = parseJsonBody(detailRes.body);
            }
          }
        }
      }
    }

    let remoteSnapshot: CloudSyncSnapshot | null = null;
    const remoteFile = gistObj?.files?.[GIST_FILENAME];
    if (remoteFile) {
      if (remoteFile.truncated && remoteFile.raw_url) {
        if (!isTrustedGithubGistRawUrl(remoteFile.raw_url)) {
          return buildClassifiedFailureResult({
            errorCode: 'unsupported_url',
            rawMessage: 'Blocked unsafe GitHub Gist raw_url host',
            provider: 'github'
          });
        }
        const rawRes = await nativeAwareRequest({
          url: remoteFile.raw_url,
          method: 'GET',
          headers,
          timeout: 25000
        });
        const parsedRaw = parseRemoteSyncJsonSnapshotResponse({
          provider: 'github',
          statusCode: rawRes.statusCode,
          body: rawRes.body,
          errorText: extractBodyErrorText(rawRes.body)
        });
        if (!parsedRaw.ok) {
          return buildClassifiedFailureResult({
            statusCode: parsedRaw.statusCode,
            errorCode: parsedRaw.errorCode,
            rawMessage: parsedRaw.rawMessage,
            provider: 'github'
          });
        }
        remoteSnapshot = parsedRaw.snapshot as CloudSyncSnapshot;
      } else if (typeof remoteFile.content === 'string') {
        const parsedInline = parseRemoteSyncJsonSnapshotResponse({
          provider: 'github',
          statusCode: 200,
          body: remoteFile.content
        });
        if (!parsedInline.ok) {
          return buildClassifiedFailureResult({
            errorCode: parsedInline.errorCode,
            rawMessage: parsedInline.rawMessage,
            provider: 'github'
          });
        }
        remoteSnapshot = parsedInline.snapshot as CloudSyncSnapshot;
      }
    }

    const parsedGistUpdatedAt = Date.parse(gistObj?.updated_at || '');
    const remoteUpdatedAt =
      (Number.isFinite(parsedGistUpdatedAt) ? parsedGistUpdatedAt : 0) ||
      Number(remoteSnapshot?.clientUpdatedAt) ||
      Number(remoteSnapshot?.updatedAt) ||
      0;

    const decision = await evaluateAndPrepareSyncWrite(
      'github',
      remoteSnapshot,
      remoteUpdatedAt,
      silent,
      strategy,
      { deferApply: true, approvedDeletionKeys: syncOptions.approvedDeletionKeys }
    );

    if (decision.status === 'conflict') {
      return {
        ok: false,
        conflict: true,
        message: '检测到 GitHub 云端与本机存在并发修改，请在弹窗中选择合并策略'
      };
    }

    if (decision.status === 'pending-deletion-confirm') {
      return {
        ok: false,
        pendingDeletionConfirm: true,
        message: '检测到来自其他设备的删除操作，待确认后继续同步'
      };
    }

    if (decision.status === 'use-remote-done') {
      if (gistId && config.value.github.gistId !== gistId) {
        config.value.github.gistId = gistId;
        saveConfig();
      }
      const outcome = finalizeApplyOutcomes(decision.applyDiff, decision.backupId);
      const msg = `已以 GitHub 云端版本为准恢复（${outcome.changeSummary} · 历史 ${decision.counts.songsCount} 首 · 喜欢 ${decision.counts.favoritesCount} 首）`;
      saveMeta(msg, 'GitHub Gist', {
        revision: decision.revision,
        remoteUpdatedAt: decision.remoteUpdatedAt,
        localDigest: decision.localDigest
      });
      return { ok: true, message: msg, ...decision.counts, ...outcome };
    }

    const snapshotToUpload = decision.snapshotToUpload;
    const contentStr = JSON.stringify(snapshotToUpload);
    let updatedGistResp: any = null;

    if (gistId && gistObj) {
      const patchRes = await nativeAwareRequest({
        url: `https://api.github.com/gists/${encodeURIComponent(gistId)}`,
        method: 'PATCH',
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify({
          files: {
            [GIST_FILENAME]: { content: contentStr }
          }
        }),
        timeout: 25000
      });
      if (patchRes.statusCode !== 200) {
        return buildClassifiedFailureResult({
          statusCode: patchRes.statusCode,
          rawMessage: extractBodyErrorText(patchRes.body) || `PATCH Gist HTTP ${patchRes.statusCode}`,
          provider: 'github'
        });
      }
      updatedGistResp = parseJsonBody(patchRes.body);
    } else {
      const createRes = await nativeAwareRequest({
        url: 'https://api.github.com/gists',
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify({
          description: '小庞奶娃音乐 - 个人云端同步（播放历史 / 收藏 / 听歌时长）',
          public: false,
          files: {
            [GIST_FILENAME]: { content: contentStr }
          }
        }),
        timeout: 25000
      });
      if (createRes.statusCode !== 201 && createRes.statusCode !== 200) {
        return buildClassifiedFailureResult({
          statusCode: createRes.statusCode,
          rawMessage: extractBodyErrorText(createRes.body) || `POST Gist HTTP ${createRes.statusCode}`,
          provider: 'github'
        });
      }
      updatedGistResp = parseJsonBody(createRes.body);
      if (updatedGistResp?.id) {
        gistId = String(updatedGistResp.id);
      }
    }

    if (gistId && config.value.github.gistId !== gistId) {
      config.value.github.gistId = gistId;
      saveConfig();
    }

    const reconciled = await reconcileAndApplyAfterUpload({
      localBeforeUpload: decision.localSnapshotBefore,
      uploadedSnapshot: snapshotToUpload,
      snapshotToApply: decision.snapshotToApply ?? null,
      fallbackApplyDiff: decision.applyDiff,
      fallbackCounts: decision.counts,
      backupReason: decision.backupReason,
      backupId: decision.backupId ?? null
    });
    const outcome = reconciled.outcome;
    const syncedLocalDigest = reconciled.syncedLocalDigest;
    const uploadedGistTs = Date.parse(updatedGistResp?.updated_at || '');
    const uploadedRemoteAt =
      (Number.isFinite(uploadedGistTs) ? uploadedGistTs : 0) ||
      snapshotToUpload.clientUpdatedAt ||
      Date.now();
    const msg = `GitHub 私有云同步完成（v${snapshotToUpload.revision} · ${outcome.changeSummary} · 历史 ${reconciled.finalCounts.songsCount} 首 · 喜欢 ${reconciled.finalCounts.favoritesCount} 首）`;
    saveMeta(msg, 'GitHub Gist', {
      revision: snapshotToUpload.revision,
      remoteUpdatedAt: uploadedRemoteAt,
      localDigest: syncedLocalDigest
    });
    return { ok: true, message: msg, ...reconciled.finalCounts, ...outcome };
  };

  // ==================== 统一同步入口 & 同步前预览 ====================

  interface RemoteSnapshotReadResult {
    ok: boolean;
    message?: string;
    errorInfo?: ClassifiedSyncError;
    remoteSnapshot: CloudSyncSnapshot | null;
    remoteUpdatedAt: number;
  }

  const fetchRemoteSnapshotReadOnly = async (): Promise<RemoteSnapshotReadResult> => {
    const provider = config.value.provider;

    if (provider === 'quick') {
      if (!hasQuickSyncEndpoint.value) {
        return {
          ...buildClassifiedFailureResult({
            errorCode: 'unsupported_url',
            rawMessage: '同步口令服务尚未初始化，请先完成 Supabase 配置或使用离线迁移 / WebDAV',
            provider: 'quick'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      const check = validateSyncCode(config.value.quick.syncCode);
      if (!check.valid) {
        return {
          ...buildClassifiedFailureResult({
            errorCode: 'auth',
            rawMessage: check.reason || '同步口令格式不正确',
            provider: 'quick'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      const normalizedCode = normalizeSyncCode(config.value.quick.syncCode);
      const lookup = await resolveQuickBlobForCode(normalizedCode);
      if (!lookup.ok) {
        return {
          ok: false,
          message: lookup.result.message,
          errorInfo: lookup.result.errorInfo,
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      migratedOldCodeDetected.value = false;
      quickSyncMode.value = lookup.found ? lookup.mode : 'v3';
      needsSecurityMigration.value = lookup.found && lookup.mode === 'legacy';

      let remoteSnapshot: CloudSyncSnapshot | null = null;
      if (lookup.found && typeof lookup.payload === 'string' && lookup.payload.trim()) {
        try {
          const plainJson = await decryptSyncPayload(lookup.payload, normalizedCode);
          const parsed = JSON.parse(plainJson);
          if (parsed && typeof parsed === 'object') {
            remoteSnapshot = parsed as CloudSyncSnapshot;
          }
        } catch (err: any) {
          return {
            ...buildClassifiedFailureResult({
              errorCode: 'decrypt',
              rawMessage: err?.message || '云端数据解密失败',
              provider: 'quick',
              extraSecrets: [normalizedCode]
            }),
            remoteSnapshot: null,
            remoteUpdatedAt: 0
          };
        }
      }
      const remoteUpdatedAt =
        Number(lookup.serverUpdatedAt) ||
        Number(remoteSnapshot?.clientUpdatedAt) ||
        Number(remoteSnapshot?.updatedAt) ||
        0;
      return { ok: true, remoteSnapshot, remoteUpdatedAt };
    }

    if (provider === 'webdav') {
      if (!isWebdavConfigured.value) {
        return {
          ...buildClassifiedFailureResult({
            errorCode: 'auth',
            rawMessage: '请先填写完整的 WebDAV 配置',
            provider: 'webdav'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      const urlCheck = validateSyncHttpsServerUrl(config.value.webdav.serverUrl, 'WebDAV 服务器地址');
      if (!urlCheck.ok) {
        return {
          ...buildClassifiedFailureResult({
            errorCode: 'unsupported_url',
            rawMessage: urlCheck.reason,
            provider: 'webdav'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      const authHeaders = getWebdavAuthHeaders();
      const { fileUrl } = normalizeWebdavUrls(config.value.webdav);
      const getRes = await nativeAwareRequest({
        url: fileUrl,
        method: 'GET',
        headers: {
          ...authHeaders,
          Accept: 'application/json'
        },
        timeout: 20000
      });
      const parsedGet = parseRemoteSyncJsonSnapshotResponse({
        provider: 'webdav',
        statusCode: getRes.statusCode,
        body: getRes.body,
        allow404Empty: true,
        errorText: extractBodyErrorText(getRes.body)
      });
      if (!parsedGet.ok) {
        return {
          ...buildClassifiedFailureResult({
            statusCode: parsedGet.statusCode,
            errorCode: parsedGet.errorCode,
            rawMessage: parsedGet.rawMessage,
            provider: 'webdav'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      const remoteSnapshot = parsedGet.snapshot as CloudSyncSnapshot | null;
      const parsedLastMod = Date.parse(getRes.headers['last-modified'] || '');
      const remoteUpdatedAt =
        (Number.isFinite(parsedLastMod) ? parsedLastMod : 0) ||
        Number(remoteSnapshot?.clientUpdatedAt) ||
        Number(remoteSnapshot?.updatedAt) ||
        0;
      return { ok: true, remoteSnapshot, remoteUpdatedAt };
    }

    // GitHub Gist 只读拉取
    if (!isGithubConfigured.value) {
      return {
        ...buildClassifiedFailureResult({
          errorCode: 'auth',
          rawMessage: '请先填写 GitHub Token',
          provider: 'github'
        }),
        remoteSnapshot: null,
        remoteUpdatedAt: 0
      };
    }
    const headers = getGithubHeaders();
    let gistId = config.value.github.gistId.trim();
    let gistObj: any = null;
    if (gistId) {
      const res = await nativeAwareRequest({
        url: `https://api.github.com/gists/${encodeURIComponent(gistId)}`,
        method: 'GET',
        headers,
        timeout: 20000
      });
      if (res.statusCode === 200) {
        gistObj = parseJsonBody(res.body);
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        return {
          ...buildClassifiedFailureResult({
            statusCode: res.statusCode,
            rawMessage: extractBodyErrorText(res.body) || `GET Gist HTTP ${res.statusCode}`,
            provider: 'github'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      } else if (res.statusCode === 404) {
        gistId = '';
      } else {
        return {
          ...buildClassifiedFailureResult({
            statusCode: res.statusCode,
            rawMessage: extractBodyErrorText(res.body) || `读取 Gist 失败（HTTP ${res.statusCode}）`,
            provider: 'github'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
    }
    if (!gistObj) {
      const listRes = await nativeAwareRequest({
        url: 'https://api.github.com/gists?per_page=30',
        method: 'GET',
        headers,
        timeout: 20000
      });
      if (listRes.statusCode === 401 || listRes.statusCode === 403) {
        return {
          ...buildClassifiedFailureResult({
            statusCode: listRes.statusCode,
            rawMessage: extractBodyErrorText(listRes.body) || `List Gist HTTP ${listRes.statusCode}`,
            provider: 'github'
          }),
          remoteSnapshot: null,
          remoteUpdatedAt: 0
        };
      }
      if (listRes.statusCode === 200) {
        const list = parseJsonBody(listRes.body);
        if (Array.isArray(list)) {
          const matched = list.find((g: any) => g?.files && g.files[GIST_FILENAME]);
          if (matched?.id) {
            const detailRes = await nativeAwareRequest({
              url: `https://api.github.com/gists/${encodeURIComponent(String(matched.id))}`,
              method: 'GET',
              headers,
              timeout: 20000
            });
            if (detailRes.statusCode === 200) {
              gistObj = parseJsonBody(detailRes.body);
            }
          }
        }
      }
    }
    let remoteSnapshot: CloudSyncSnapshot | null = null;
    const remoteFile = gistObj?.files?.[GIST_FILENAME];
    if (remoteFile) {
      if (remoteFile.truncated && remoteFile.raw_url) {
        if (!isTrustedGithubGistRawUrl(remoteFile.raw_url)) {
          return {
            ...buildClassifiedFailureResult({
              errorCode: 'unsupported_url',
              rawMessage: 'Blocked unsafe GitHub Gist raw_url host',
              provider: 'github'
            }),
            remoteSnapshot: null,
            remoteUpdatedAt: 0
          };
        }
        const rawRes = await nativeAwareRequest({
          url: remoteFile.raw_url,
          method: 'GET',
          headers,
          timeout: 25000
        });
        const parsedRaw = parseRemoteSyncJsonSnapshotResponse({
          provider: 'github',
          statusCode: rawRes.statusCode,
          body: rawRes.body,
          errorText: extractBodyErrorText(rawRes.body)
        });
        if (!parsedRaw.ok) {
          return {
            ...buildClassifiedFailureResult({
              statusCode: parsedRaw.statusCode,
              errorCode: parsedRaw.errorCode,
              rawMessage: parsedRaw.rawMessage,
              provider: 'github'
            }),
            remoteSnapshot: null,
            remoteUpdatedAt: 0
          };
        }
        remoteSnapshot = parsedRaw.snapshot as CloudSyncSnapshot;
      } else if (typeof remoteFile.content === 'string') {
        const parsedInline = parseRemoteSyncJsonSnapshotResponse({
          provider: 'github',
          statusCode: 200,
          body: remoteFile.content
        });
        if (!parsedInline.ok) {
          return {
            ...buildClassifiedFailureResult({
              errorCode: parsedInline.errorCode,
              rawMessage: parsedInline.rawMessage,
              provider: 'github'
            }),
            remoteSnapshot: null,
            remoteUpdatedAt: 0
          };
        }
        remoteSnapshot = parsedInline.snapshot as CloudSyncSnapshot;
      }
    }
    const parsedGistUpdatedAt = Date.parse(gistObj?.updated_at || '');
    const remoteUpdatedAt =
      (Number.isFinite(parsedGistUpdatedAt) ? parsedGistUpdatedAt : 0) ||
      Number(remoteSnapshot?.clientUpdatedAt) ||
      Number(remoteSnapshot?.updatedAt) ||
      0;
    return { ok: true, remoteSnapshot, remoteUpdatedAt };
  };

  /**
   * 同步前非破坏性预检：计算本地与云端合并摘要与差异列表，检测到变化时弹出确认预览
   */
  const prepareSyncPreview = async (): Promise<CloudSyncResult> => {
    if (syncing.value || previewing.value) {
      applyFailureEvent({ type: 'busy' });
      return { ok: false, busy: true, message: '正在同步中，请稍候...' };
    }
    if (!isConfigured.value) {
      return { ok: false, message: '尚未开启云同步，点一下即可生成专属同步口令' };
    }
    if (isOfflineRightNow()) {
      applyFailureEvent({ type: 'offline' });
      return { ok: false, waitingForNetwork: true, message: '等待联网 · 网络恢复后将自动同步' };
    }

    previewing.value = true;
    try {
      const hostCheck = await syncNativeAllowedHosts({
        interactive: true,
        provider: config.value.provider
      });
      if (!hostCheck.ok) {
        return {
          ok: false,
          pendingHostConfirm: true,
          message: '已取消放行自建同步服务器，当前地址保持未授权'
        };
      }
      const remoteRes = await fetchRemoteSnapshotReadOnly();
      if (!remoteRes.ok) {
        if (isOfflineRightNow()) {
          applyFailureEvent({ type: 'offline' });
          return { ok: false, waitingForNetwork: true, message: '等待联网 · 网络恢复后将自动同步' };
        }
        const classified =
          remoteRes.errorInfo ||
          classifyCloudSyncError({
            rawMessage: remoteRes.message || '读取云端状态失败',
            provider: config.value.provider,
            isNativeEnv: isAndroid(),
            activeSecrets: getActiveSecretsList()
          });
        applyFailureEvent({ type: 'failure', error: classified, silent: false });
        return {
          ok: false,
          message: redactSyncSecrets(remoteRes.message || classified.reason, getActiveSecretsList()),
          errorInfo: classified
        };
      }

      const localSnapshot = await buildLocalSnapshot();
      const preview = computeSyncMergePreview(localSnapshot, remoteRes.remoteSnapshot);

      if (!preview.hasChanges) {
        if (remoteRes.remoteSnapshot) {
          const digest = computeSyncSnapshotDigest(localSnapshot);
          saveMeta('本地与云端已一致，无需合并', providerDisplayName.value, {
            revision: Math.max(Number(remoteRes.remoteSnapshot.revision) || 0, lastSyncedRevision.value),
            remoteUpdatedAt:
              remoteRes.remoteUpdatedAt ||
              remoteRes.remoteSnapshot.clientUpdatedAt ||
              remoteRes.remoteSnapshot.updatedAt ||
              Date.now(),
            localDigest: digest
          });
          applyFailureEvent({ type: 'success' });
          return { ok: true, message: '本地与云端数据已一致，无需合并' };
        }
        previewing.value = false;
        return await syncNow(false, 'smart-merge');
      }

      const detection = detectSyncConflict({
        localSnapshot,
        remoteSnapshot: remoteRes.remoteSnapshot,
        remoteUpdatedAt: remoteRes.remoteUpdatedAt,
        lastRemoteUpdatedAt: lastRemoteUpdatedAt.value,
        lastSyncedRevision: lastSyncedRevision.value,
        lastSyncedLocalDigest: lastSyncedLocalDigest.value,
        currentDeviceId
      });

      pendingSyncPreview.value = {
        provider: config.value.provider,
        hasConflict: detection.hasConflict,
        conflictReason: detection.reason,
        localSnapshot,
        remoteSnapshot: remoteRes.remoteSnapshot,
        remoteUpdatedAt: remoteRes.remoteUpdatedAt,
        localSummary: buildSnapshotSummary(localSnapshot, localSnapshot.clientUpdatedAt),
        remoteSummary: buildSnapshotSummary(
          remoteRes.remoteSnapshot || { deviceName: '云端尚无备份' },
          remoteRes.remoteUpdatedAt
        ),
        preview,
        diffPreview: computeSyncConflictDiff(localSnapshot, remoteRes.remoteSnapshot)
      };

      return {
        ok: true,
        previewPending: true,
        message: preview.summaryText
      };
    } catch (err: any) {
      if (isOfflineRightNow()) {
        applyFailureEvent({ type: 'offline' });
        return { ok: false, waitingForNetwork: true, message: '等待联网 · 网络恢复后将自动同步' };
      }
      const rawErr = redactSyncSecrets(err?.message || err || '同步预览失败', getActiveSecretsList());
      const classified = classifyCloudSyncError({
        rawMessage: rawErr,
        provider: config.value.provider,
        isNativeEnv: isAndroid(),
        activeSecrets: getActiveSecretsList()
      });
      applyFailureEvent({ type: 'failure', error: classified, silent: false });
      return {
        ok: false,
        message: classified.category === 'unsupported_url' ? classified.reason : `检查云端变更失败：${classified.reason}`,
        errorInfo: classified
      };
    } finally {
      previewing.value = false;
    }
  };

  const confirmPendingSyncPreview = async (
    strategy: ConflictResolutionStrategy = 'smart-merge'
  ): Promise<CloudSyncResult> => {
    const previewState = pendingSyncPreview.value;
    pendingSyncPreview.value = null;
    if (previewState && previewState.provider !== config.value.provider) {
      config.value.provider = previewState.provider;
      saveConfig();
    }
    const res = await syncNow(false, strategy);
    if (config.value.provider === 'quick' && config.value.quick.syncCode) {
      await clearPendingMigrationIfRestoredCode(config.value.quick.syncCode, Boolean(res.ok));
    }
    return res;
  };

  const dismissPendingSyncPreview = () => {
    pendingSyncPreview.value = null;
  };

  const isOfflineRightNow = () => {
    if (offlineStore.isOffline) return true;
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  };

  watch(
    () => offlineStore.isOnline,
    (online) => {
      if (online && waitingForNetwork.value && isConfigured.value) {
        waitingForNetwork.value = false;
        void syncNow(true).catch(() => {});
      }
    }
  );

  const syncNow = async (
    silent = false,
    strategy?: ConflictResolutionStrategy,
    syncOptions: { approvedDeletionKeys?: ReadonlySet<string> } = {}
  ): Promise<CloudSyncResult> => {
    if (syncing.value) {
      applyFailureEvent({ type: 'busy' });
      return { ok: false, busy: true, message: '正在同步中，请稍候...' };
    }
    if (silent && pendingRemoteDeletion.value?.modalOpen) {
      return {
        ok: false,
        pendingDeletionConfirm: true,
        message: '正在等待确认来自其他设备的删除操作'
      };
    }
    if (!isConfigured.value) {
      return { ok: false, message: '尚未开启云同步，点一下即可生成专属同步口令' };
    }
    if (isOfflineRightNow()) {
      applyFailureEvent({ type: 'offline' });
      return { ok: false, waitingForNetwork: true, message: '等待联网 · 网络恢复后将自动同步' };
    }

    syncing.value = true;
    try {
      const hostCheck = await syncNativeAllowedHosts({
        interactive: !silent,
        provider: config.value.provider
      });
      if (!hostCheck.ok) {
        if (hostCheck.errorMessage && hostCheck.status === 'rejected' && hostCheck.pendingHosts.length === 0) {
          return buildClassifiedFailureResult({
            errorCode: 'unsupported_url',
            rawMessage: hostCheck.errorMessage,
            provider: config.value.provider
          });
        }
        return {
          ok: false,
          pendingHostConfirm: true,
          message: silent
            ? '自建同步地址待确认，请打开云同步页面确认后继续同步'
            : '已取消放行自建同步服务器，当前地址保持未授权'
        };
      }
      let res: CloudSyncResult;
      try {
        if (config.value.provider === 'quick') {
          res = await syncQuickCode(silent, strategy, syncOptions);
        } else if (config.value.provider === 'github') {
          res = await syncGithubGist(silent, strategy, syncOptions);
        } else {
          res = await syncWebdav(silent, strategy, syncOptions);
        }
      } catch (err: any) {
        const rawErr = redactSyncSecrets(err?.message || err || '同步异常', getActiveSecretsList());
        if (!silent) {
          console.error('[CloudSync] sync failed:', rawErr);
        }
        const errInfo = classifyCloudSyncError({
          rawMessage: rawErr,
          provider: config.value.provider,
          isNativeEnv: isAndroid(),
          activeSecrets: getActiveSecretsList()
        });
        res = {
          ok: false,
          message: errInfo.category === 'unsupported_url' ? errInfo.reason : `云同步失败：${errInfo.reason}`,
          errorInfo: errInfo
        };
      }

      if (res.ok) {
        applyFailureEvent({ type: 'success' });
        if (silent && res.historyTrimmed && registeredCloudSyncToastSink) {
          registeredCloudSyncToastSink(
            `播放历史因云端 480KB 体积上限已精简为最近 ${res.historyTrimmed.keptCount} 首（本机保留全部 ${res.historyTrimmed.originalCount} 首）`,
            'ri-information-line',
            5000
          );
        }
        return res;
      }

      if (res.migratedOldCode) {
        const { shouldToast } = applyFailureEvent({
          type: 'failure',
          error: res.errorInfo!,
          silent
        });
        if (silent && shouldToast && registeredCloudSyncToastSink) {
          registeredCloudSyncToastSink(
            pendingMigrationMatchesCurrentCode.value
              ? '检测到待完成的口令升级，请打开云同步页面点击「继续完成升级」'
              : '旧同步口令已迁移至新口令，已停止上传；请在设置中更换为新口令',
            'ri-error-warning-line',
            5000
          );
        }
        return res;
      }

      if (res.conflict || res.busy || res.pendingDeletionConfirm || res.pendingHostConfirm) {
        return res;
      }

      if (res.waitingForNetwork || isOfflineRightNow()) {
        applyFailureEvent({ type: 'offline' });
        return {
          ...res,
          waitingForNetwork: true,
          message: '等待联网 · 网络恢复后将自动同步'
        };
      }

      const classified =
        res.errorInfo ||
        classifyCloudSyncError({
          rawMessage: res.message,
          provider: config.value.provider,
          isNativeEnv: isAndroid(),
          activeSecrets: getActiveSecretsList()
        });
      const enrichedRes: CloudSyncResult = {
        ...res,
        message: redactSyncSecrets(res.message, getActiveSecretsList()),
        errorInfo: classified
      };
      const { shouldToast } = applyFailureEvent({ type: 'failure', error: classified, silent });
      if (silent && shouldToast && registeredCloudSyncToastSink) {
        registeredCloudSyncToastSink(
          `连续 3 次自动同步失败（${classified.title}）：${classified.reason}`,
          'ri-error-warning-line',
          5000
        );
      }
      return enrichedRes;
    } finally {
      syncing.value = false;
    }
  };

  const confirmPendingSyncHost = async (): Promise<CloudSyncResult> => {
    const res = await syncNativeAllowedHosts({ interactive: true });
    if (res.ok) {
      return { ok: true, message: '已确认放行自建同步服务器主机' };
    }
    return {
      ok: false,
      pendingHostConfirm: true,
      message: '未放行该自建同步主机，当前地址保持待确认'
    };
  };

  const resolvePendingConflict = async (
    strategy: ConflictResolutionStrategy
  ): Promise<CloudSyncResult> => {
    const conflict = pendingConflict.value;
    pendingConflict.value = null;
    if (conflict && conflict.provider !== config.value.provider) {
      config.value.provider = conflict.provider;
      saveConfig();
    }
    const res = await syncNow(false, strategy);
    if (config.value.provider === 'quick' && config.value.quick.syncCode) {
      await clearPendingMigrationIfRestoredCode(config.value.quick.syncCode, Boolean(res.ok));
    }
    return res;
  };

  const dismissPendingConflict = () => {
    pendingConflict.value = null;
  };

  const openPendingRemoteDeletionModal = () => {
    if (pendingRemoteDeletion.value) {
      pendingRemoteDeletion.value = {
        ...pendingRemoteDeletion.value,
        modalOpen: true
      };
    }
  };

  const closePendingRemoteDeletionModal = () => {
    if (pendingRemoteDeletion.value) {
      pendingRemoteDeletion.value = {
        ...pendingRemoteDeletion.value,
        modalOpen: false
      };
    }
  };

  const dismissHistoryTrimNotice = () => {
    lastHistoryTrimNotice.value = null;
  };

  const dismissDeletionUndo = () => {
    lastDeletionUndo.value = null;
  };

  const resolvePendingRemoteDeletion = async (
    choice: 'keep' | 'approve'
  ): Promise<CloudSyncResult> => {
    const pending = pendingRemoteDeletion.value;
    if (!pending) {
      return { ok: false, message: '当前没有待处理的云端删除确认' };
    }
    if (pending.provider !== config.value.provider) {
      config.value.provider = pending.provider;
      saveConfig();
    }

    if (choice === 'keep') {
      const descriptors: KeptItemDescriptor[] = [];
      const keptPlaylistIds = new Set<string>();
      for (const cat of pending.diff.categories) {
        for (const item of cat.deletedItems) {
          if (item.category === 'playlistTracks') {
            descriptors.push({
              category: 'playlistTracks',
              id: item.id,
              playlistId: item.playlistId
            });
            if (item.playlistId) keptPlaylistIds.add(item.playlistId);
          } else if (item.category === 'playHistory') {
            descriptors.push({
              category: 'playHistory',
              id: item.id,
              historyKind: item.historyKind
            });
          } else {
            descriptors.push({
              category: item.category,
              id: item.id
            });
            if (item.category === 'customPlaylists') keptPlaylistIds.add(item.id);
          }
        }
      }
      const now = Date.now();
      const keepTs = Math.max(now, pending.maxRemoteTombstoneTs + 1);
      syncTombstoneStore.markKeptItems(descriptors, now, pending.maxRemoteTombstoneTs);

      if (keptPlaylistIds.size > 0) {
        const localPlaylists = loadLocalCustomPlaylists();
        let mutated = false;
        const nextPlaylists = localPlaylists.map((pl) => {
          if (keptPlaylistIds.has(String(pl.id))) {
            mutated = true;
            return { ...pl, updatedAt: Math.max(Number(pl.updatedAt) || 0, keepTs) };
          }
          return pl;
        });
        if (mutated) {
          saveLocalCustomPlaylists(nextPlaylists);
        }
      }

      pendingRemoteDeletion.value = null;
      if (pending.action === 'migrate') {
        return migrateQuickSyncCodeToV3({
          ...(webConfirmedMigrationCode.value
            ? {
                webNewCodeConfirmed: true,
                preferredNewCode: webConfirmedMigrationCode.value
              }
            : {})
        });
      }
      const syncRes = await syncNow(false, 'smart-merge');
      if (syncRes.ok) {
        if (config.value.provider === 'quick' && config.value.quick.syncCode) {
          await clearPendingMigrationIfRestoredCode(config.value.quick.syncCode, true);
        }
        return {
          ...syncRes,
          message: `已保留这些本机项目并同步回其他设备（${syncRes.changeSummary || '已更新'}）`
        };
      }
      return syncRes;
    }

    // 同意删除：仅允许应用弹窗中已展示并确认的删除项；若重新拉取后出现任何新增删除项则重新要求确认
    const approvedKeys = new Set(collectSyncApplyDeletionKeys(pending.diff));
    pendingRemoteDeletion.value = null;
    if (pending.action === 'migrate') {
      const migApproveRes = await migrateQuickSyncCodeToV3({
        approvedDeletionKeys: approvedKeys,
        ...(webConfirmedMigrationCode.value
          ? {
              webNewCodeConfirmed: true,
              preferredNewCode: webConfirmedMigrationCode.value
            }
          : {})
      });
      if (migApproveRes.pendingDeletionConfirm) {
        return {
          ...migApproveRes,
          message: '重新拉取后检测到新增删除项，请再次确认'
        };
      }
      return migApproveRes;
    }
    const approveRes = await syncNow(false, pending.strategy || 'smart-merge', {
      approvedDeletionKeys: approvedKeys
    });
    if (approveRes.ok && config.value.provider === 'quick' && config.value.quick.syncCode) {
      await clearPendingMigrationIfRestoredCode(config.value.quick.syncCode, true);
    }
    if (approveRes.pendingDeletionConfirm) {
      return {
        ...approveRes,
        message: '重新拉取后检测到新增删除项，请再次确认'
      };
    }
    return approveRes;
  };

  const undoLastApprovedDeletion = async (): Promise<CloudSyncResult> => {
    const undo = lastDeletionUndo.value;
    if (!undo?.backupId) {
      return { ok: false, message: '暂无可撤销的删除记录' };
    }
    const res = await rollbackToBackup(undo.backupId);
    if (res.ok) {
      lastDeletionUndo.value = null;
      return {
        ...res,
        message: `已撤销删除并恢复先前本地快照（共涉及 ${undo.deletedCount} 项），下次同步将继续保留`
      };
    }
    return res;
  };

  const testConnection = async (): Promise<CloudSyncResult> => {
    if (config.value.provider === 'quick') return testQuickSyncConnection();
    if (config.value.provider === 'github') return testGithubConnection();
    return testWebdavConnection();
  };

  const exportBackupJsonString = async (): Promise<string> => {
    const snapshot = await buildLocalSnapshot();
    return JSON.stringify(snapshot, null, 2);
  };

  /**
   * 一键导出 AES-256-GCM 加密备份 JSON（复用同步口令或自定义强口令）
   */
  const exportEncryptedBackupJsonString = async (
    rawPassphrase?: string
  ): Promise<{ ok: boolean; json?: string; passHint?: string; message: string }> => {
    const candidate = (rawPassphrase?.trim() || config.value.quick.syncCode.trim());
    const normalized = candidate ? normalizeSyncCode(candidate) : '';
    const check = validateSyncCode(normalized);
    if (!check.valid) {
      return {
        ok: false,
        needsPassphrase: true,
        message: check.reason || '请提供至少 10 位含字母和数字的备份口令（或先开启同步口令）'
      } as any;
    }
    const snapshot = await buildLocalSnapshot();
    const encryptedEnvelope = await encryptSyncPayload(JSON.stringify(snapshot), normalized);
    const wrapped = {
      format: 'xiaopang-encrypted-backup-v1',
      exportedAt: Date.now(),
      deviceName: effectiveDeviceName.value,
      revision: snapshot.revision,
      encryptedPayload: encryptedEnvelope
    };
    return {
      ok: true,
      json: JSON.stringify(wrapped, null, 2),
      passHint: `${normalized.slice(0, 4)}••••${normalized.slice(-2)}`,
      message: '加密备份生成成功（AES-256-GCM）'
    };
  };

  const importBackupJsonString = async (
    rawText: string,
    mode: 'merge' | 'replace' = 'merge',
    rawPassphrase?: string
  ): Promise<CloudSyncResult> => {
    try {
      let parsed: any = JSON.parse(rawText.trim());
      if (!parsed || typeof parsed !== 'object') {
        return { ok: false, message: '无效的备份 JSON 格式' };
      }

      // 自动识别加密备份格式（xiaopang-encrypted-backup-v1 或直接 AES-GCM 密文信封）
      const encryptedStr: string | null =
        parsed.format === 'xiaopang-encrypted-backup-v1' && typeof parsed.encryptedPayload === 'string'
          ? parsed.encryptedPayload
          : parsed.enc === 'aes-gcm' && typeof parsed.ct === 'string'
            ? rawText.trim()
            : null;

      if (encryptedStr) {
        const candidate = rawPassphrase?.trim() || config.value.quick.syncCode.trim();
        if (!candidate) {
          return {
            ok: false,
            needsPassphrase: true,
            message: '检测到加密备份文件，请输入导出时使用的同步口令或备份密码'
          };
        }
        try {
          const plain = await decryptSyncPayload(encryptedStr, normalizeSyncCode(candidate));
          parsed = JSON.parse(plain);
        } catch (decErr: any) {
          return {
            ok: false,
            needsPassphrase: true,
            message: `加密备份解密失败：${decErr?.message || '请检查解密口令是否正确'}`
          };
        }
      }

      if (!parsed || typeof parsed !== 'object' || (!parsed.playHistory && !parsed.favoriteList && !parsed.listeningStats)) {
        return { ok: false, message: '内容中未找到播放历史、收藏或听歌统计数据' };
      }

      // 导入前自动保留本机快照支持一键回滚
      await recordLocalBackupSnapshot('before-import');
      const counts = await applyRemoteSnapshot(parsed as CloudSyncSnapshot, mode, {
        restoreFromBackup: true,
        backupAlreadyRecorded: true
      });
      const modeLabel = mode === 'replace' ? '覆盖恢复' : '智能合并';
      const msg = `${encryptedStr ? '加密备份' : ''}${modeLabel}成功（历史 ${counts.songsCount} 首 · 喜欢 ${counts.favoritesCount} 首）`;
      saveMeta(msg, encryptedStr ? '加密备份' : '本地备份');
      return { ok: true, message: msg, ...counts };
    } catch (err: any) {
      return { ok: false, message: `解析备份失败：${err?.message || 'JSON 语法错误'}` };
    }
  };

  /**
   * 一键回滚至某次同步前自动保存的本地快照
   */
  const rollbackToBackup = async (backupId: string): Promise<CloudSyncResult> => {
    const target = localBackups.value.find((b) => b.id === backupId);
    if (!target || !target.snapshot) {
      return { ok: false, message: '未找到对应的本地快照' };
    }
    await recordLocalBackupSnapshot('before-rollback');
    const counts = await applyRemoteSnapshot(target.snapshot, 'replace', {
      restoreFromBackup: true,
      backupAlreadyRecorded: true
    });
    const msg = `已回滚至本地快照（历史 ${counts.songsCount} 首 · 喜欢 ${counts.favoritesCount} 首）`;
    saveMeta(msg, '本地快照回滚');
    return { ok: true, message: msg, ...counts };
  };

  const deleteLocalBackup = (backupId: string) => {
    const next = localBackups.value.filter((b) => b.id !== backupId);
    const saved = persistLocalBackups(next);
    if (saved) localBackups.value = saved;
  };

  const runAutoSyncOnLaunch = () => {
    if (!isConfigured.value || !config.value.autoSyncOnLaunch) return;
    if (migratedOldCodeDetected.value && config.value.provider === 'quick') return;
    window.setTimeout(() => {
      syncNow(true).catch(() => {});
    }, 2800);
  };

  const scheduleAutoSyncAfterPlay = () => {
    if (!isConfigured.value || !config.value.autoSyncOnPlay) return;
    if (migratedOldCodeDetected.value && config.value.provider === 'quick') return;
    const now = Date.now();
    const cooldownMs = 45000;
    const delay = Math.max(5000, cooldownMs - (now - lastPlaySyncAt));
    if (playSyncTimer !== null) {
      window.clearTimeout(playSyncTimer);
    }
    playSyncTimer = window.setTimeout(() => {
      playSyncTimer = null;
      lastPlaySyncAt = Date.now();
      syncNow(true).catch(() => {});
    }, delay);
  };

  const scheduleAutoSyncAfterFavoriteChange = () => {
    if (!isConfigured.value || !config.value.syncFavorites) return;
    if (!config.value.autoSyncOnPlay && !config.value.autoSyncOnLaunch) return;
    if (migratedOldCodeDetected.value && config.value.provider === 'quick') return;
    if (favoriteSyncTimer !== null) {
      window.clearTimeout(favoriteSyncTimer);
    }
    favoriteSyncTimer = window.setTimeout(() => {
      favoriteSyncTimer = null;
      if (syncing.value) {
        if (!favoriteResyncRetryScheduled) {
          favoriteResyncRetryScheduled = true;
          window.setTimeout(() => {
            favoriteResyncRetryScheduled = false;
            scheduleAutoSyncAfterFavoriteChange();
          }, 2500);
        }
        return;
      }
      favoriteResyncRetryScheduled = false;
      syncNow(true).catch(() => {});
    }, 3500);
  };

  registerFavoriteAutoSyncHandler(scheduleAutoSyncAfterFavoriteChange);

  return {
    config,
    lastSyncAt,
    lastSyncMsg,
    lastSyncProvider,
    lastSyncedRevision,
    effectiveDeviceName,
    localBackups,
    backupWriteFailed,
    pendingConflict,
    pendingSyncPreview,
    pendingRemoteDeletion,
    hasPendingRemoteDeletion,
    pendingSyncHostConfirm,
    hasPendingSyncHostConfirm,
    confirmPendingSyncHost,
    lastDeletionUndo,
    lastHistoryTrimNotice,
    syncing,
    previewing,
    testing,
    quickSyncMode,
    needsSecurityMigration,
    migratedOldCodeDetected,
    pendingMigrationCode,
    pendingMigrationMeta,
    pendingMigrationMatchesCurrentCode,
    hasMismatchedPendingMigration,
    hasPendingMigration,
    abandonPendingMigration,
    lastMigrationNewCode,
    dismissMigrationNewCode,
    lastFailureAt,
    lastFailureCategory,
    lastFailureTitle,
    lastFailureReason,
    lastFailureActionHint,
    lastFailureRaw,
    consecutiveFailures,
    waitingForNetwork,
    isWaitingForNetwork,
    hasQuickSyncEndpoint,
    isBuiltinQuickSyncReady,
    isQuickSyncConfigured,
    isWebdavConfigured,
    isGithubConfigured,
    isConfigured,
    providerDisplayName,
    saveConfig,
    setDeviceName,
    testConnection,
    testQuickSyncConnection,
    enableQuickSyncWithCode,
    prepareWebMigrationCode,
    migrateQuickSyncCodeToV3,
    disconnectQuickSync,
    prepareSyncPreview,
    confirmPendingSyncPreview,
    dismissPendingSyncPreview,
    syncNow,
    resolvePendingConflict,
    dismissPendingConflict,
    openPendingRemoteDeletionModal,
    closePendingRemoteDeletionModal,
    resolvePendingRemoteDeletion,
    undoLastApprovedDeletion,
    dismissHistoryTrimNotice,
    dismissDeletionUndo,
    exportBackupJsonString,
    exportEncryptedBackupJsonString,
    importBackupJsonString,
    rollbackToBackup,
    deleteLocalBackup,
    runAutoSyncOnLaunch,
    scheduleAutoSyncAfterPlay,
    scheduleAutoSyncAfterFavoriteChange
  };
});
