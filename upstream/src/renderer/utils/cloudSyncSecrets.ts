/**
 * 云同步敏感凭据隔离与迁移工具
 * - 将 github.token / webdav.password / quick.syncCode 从明文 localStorage 中剥离
 * - 原生端逐项迁移旧明文，安全存储写入成功后才清除对应旧值
 * - Web / PWA 端敏感凭据仅驻留当次会话内存，绝不回写 localStorage
 */

export const SECRET_KEY_GITHUB_TOKEN = 'cloud_sync_github_token';
export const SECRET_KEY_WEBDAV_PASSWORD = 'cloud_sync_webdav_password';
export const SECRET_KEY_QUICK_SYNC_CODE = 'cloud_sync_quick_code';
export const SECRET_KEY_PENDING_MIGRATION_CODE = 'cloud_sync_pending_migration_code';

export interface PendingMigrationMeta {
  oldSyncId: string;
  newSyncId: string;
  createdAt: number;
}

export interface CloudSyncConfigLike {
  provider?: string;
  customDeviceName?: string;
  autoSyncOnLaunch?: boolean;
  autoSyncOnPlay?: boolean;
  syncHistory?: boolean;
  syncFavorites?: boolean;
  syncListeningStats?: boolean;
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
  [key: string]: any;
}

export interface SecretStoreAdapter {
  getSecret(key: string): string;
  setSecret(key: string, value: string): boolean;
  removeSecret(key: string): boolean;
}

export interface AsyncSecretStoreAdapter extends SecretStoreAdapter {
  getSecretAsync(key: string): Promise<string>;
  setSecretAsync(key: string, value: string): Promise<boolean>;
  removeSecretAsync(key: string): Promise<boolean>;
}

function cloneObj<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

export function sanitizeCloudSyncConfigForStorage<T extends CloudSyncConfigLike>(cfg: T): T {
  const cloned = cloneObj(cfg);
  cloned.quick = { ...cloned.quick, syncCode: '' };
  cloned.webdav = { ...cloned.webdav, password: '' };
  cloned.github = { ...cloned.github, token: '' };
  return cloned;
}

// 仅沿用磁盘上尚未迁移的旧值，绝不从当前输入或内存配置中提取明文。
function retainLegacySecrets(
  sanitized: CloudSyncConfigLike,
  raw: string | null,
  keys: Set<string>
): void {
  if (!raw || !keys.size) return;
  const old = JSON.parse(raw);
  if (keys.has(SECRET_KEY_QUICK_SYNC_CODE) && typeof old?.quick?.syncCode === 'string') {
    sanitized.quick.syncCode = old.quick.syncCode;
  }
  if (keys.has(SECRET_KEY_WEBDAV_PASSWORD) && typeof old?.webdav?.password === 'string') {
    sanitized.webdav.password = old.webdav.password;
  }
  if (keys.has(SECRET_KEY_GITHUB_TOKEN) && typeof old?.github?.token === 'string') {
    sanitized.github.token = old.github.token;
  }
}

export function hydrateAndMigrateCloudSyncConfig<T extends CloudSyncConfigLike>(params: {
  rawStoredJson: string | null;
  defaultConfig: T;
  isNativeEnv: boolean;
  secretStore: SecretStoreAdapter;
  writeStorage: (json: string) => void;
  onPersistenceError?: () => void;
}): T {
  const { rawStoredJson, defaultConfig, isNativeEnv, secretStore, writeStorage } = params;

  let merged: T = cloneObj(defaultConfig);
  let legacyQuickCode = '';
  let legacyWebdavPassword = '';
  let legacyGithubToken = '';
  let hadLegacyPlaintextSecrets = false;

  if (rawStoredJson) {
    try {
      const parsed = JSON.parse(rawStoredJson);
      if (parsed && typeof parsed === 'object') {
        merged = {
          ...cloneObj(defaultConfig),
          ...parsed,
          quick: { ...cloneObj(defaultConfig.quick), ...(parsed.quick || {}) },
          webdav: { ...cloneObj(defaultConfig.webdav), ...(parsed.webdav || {}) },
          github: { ...cloneObj(defaultConfig.github), ...(parsed.github || {}) }
        };
        legacyQuickCode = String(parsed.quick?.syncCode || '');
        legacyWebdavPassword = String(parsed.webdav?.password || '');
        legacyGithubToken = String(parsed.github?.token || '');
        hadLegacyPlaintextSecrets = Boolean(
          legacyQuickCode || legacyWebdavPassword || legacyGithubToken
        );
      }
    } catch {
      merged = cloneObj(defaultConfig);
    }
  }

  const failed = new Set<string>();
  if (isNativeEnv) {
    for (const [key, value] of [
      [SECRET_KEY_QUICK_SYNC_CODE, legacyQuickCode],
      [SECRET_KEY_WEBDAV_PASSWORD, legacyWebdavPassword],
      [SECRET_KEY_GITHUB_TOKEN, legacyGithubToken]
    ]) {
      if (!value) continue;
      try {
        if (secretStore.setSecret(key, value) !== true) failed.add(key);
      } catch {
        failed.add(key);
      }
    }
    const readSecret = (key: string) => {
      try {
        return secretStore.getSecret(key) || '';
      } catch {
        failed.add(key);
        return '';
      }
    };
    merged.quick.syncCode = legacyQuickCode || readSecret(SECRET_KEY_QUICK_SYNC_CODE);
    merged.webdav.password = legacyWebdavPassword || readSecret(SECRET_KEY_WEBDAV_PASSWORD);
    merged.github.token = legacyGithubToken || readSecret(SECRET_KEY_GITHUB_TOKEN);
  }

  let writeFailed = false;
  if (hadLegacyPlaintextSecrets) {
    try {
      const sanitized = sanitizeCloudSyncConfigForStorage(merged);
      retainLegacySecrets(sanitized, rawStoredJson, failed);
      writeStorage(JSON.stringify(sanitized));
    } catch {
      writeFailed = true;
    }
  }
  if (failed.size || writeFailed) params.onPersistenceError?.();

  return merged;
}

export function persistCloudSyncConfigSecurely<T extends CloudSyncConfigLike>(params: {
  config: T;
  isNativeEnv: boolean;
  secretStore: SecretStoreAdapter;
  readStorage?: () => string | null;
  writeStorage: (json: string) => void;
  onPersistenceError?: () => void;
}): string {
  const { config, isNativeEnv, secretStore, writeStorage } = params;

  const failedWrites = new Set<string>();
  let persistenceError = false;
  if (isNativeEnv) {
    const syncCode = String(config.quick?.syncCode || '');
    const webdavPwd = String(config.webdav?.password || '');
    const githubToken = String(config.github?.token || '');

    for (const [key, value] of [
      [SECRET_KEY_QUICK_SYNC_CODE, syncCode],
      [SECRET_KEY_WEBDAV_PASSWORD, webdavPwd],
      [SECRET_KEY_GITHUB_TOKEN, githubToken]
    ]) {
      let saved = false;
      try {
        saved = value ? secretStore.setSecret(key, value) : secretStore.removeSecret(key);
      } catch {
        saved = false;
      }
      if (saved !== true) {
        persistenceError = true;
        // 用户主动清空时，即使保险箱暂不可用，也不能恢复旧明文。
        if (value) failedWrites.add(key);
      }
    }
  }

  const sanitized = sanitizeCloudSyncConfigForStorage(config);
  const sanitizedJson = JSON.stringify(sanitized);
  try {
    if (failedWrites.size && params.readStorage) {
      retainLegacySecrets(sanitized, params.readStorage(), failedWrites);
      writeStorage(JSON.stringify(sanitized));
    } else {
      writeStorage(sanitizedJson);
    }
  } catch {
    persistenceError = true;
  }
  if (persistenceError) params.onPersistenceError?.();
  return sanitizedJson;
}

/**
 * 在任何云端迁移写入之前，按与现有 syncCode 同等的保护级别持久化待迁移新口令：
 * - 原生端（Android Keystore / iOS Keychain）写入硬件级安全存储，写入失败立即返回 false 中止迁移；
 * - Web / PWA 端仅保留在会话内存，meta 存储中绝不写入明文新口令。
 */
export function persistPendingMigrationCode(params: {
  newCode: string;
  meta: PendingMigrationMeta;
  isNativeEnv: boolean;
  secretStore: SecretStoreAdapter;
  writeMetaStorage: (metaJson: string) => void;
}): boolean {
  const code = String(params.newCode || '').trim();
  if (!code) return false;

  if (params.isNativeEnv) {
    const saved = params.secretStore.setSecret(SECRET_KEY_PENDING_MIGRATION_CODE, code);
    if (!saved) return false;
  }

  try {
    const safeMeta: PendingMigrationMeta = {
      oldSyncId: String(params.meta?.oldSyncId || ''),
      newSyncId: String(params.meta?.newSyncId || ''),
      createdAt: Number(params.meta?.createdAt) || Date.now()
    };
    params.writeMetaStorage(JSON.stringify(safeMeta));
  } catch {
    // ignore meta storage errors
  }
  return true;
}

export function hydratePendingMigrationState(params: {
  rawMetaJson: string | null;
  isNativeEnv: boolean;
  secretStore: SecretStoreAdapter;
  inMemoryCode?: string;
}): { newCode: string; meta: PendingMigrationMeta | null } {
  let meta: PendingMigrationMeta | null = null;
  if (params.rawMetaJson) {
    try {
      const parsed = JSON.parse(params.rawMetaJson);
      if (parsed && typeof parsed === 'object') {
        meta = {
          oldSyncId: String(parsed.oldSyncId || ''),
          newSyncId: String(parsed.newSyncId || ''),
          createdAt: Number(parsed.createdAt) || 0
        };
      }
    } catch {
      meta = null;
    }
  }

  let newCode = String(params.inMemoryCode || '').trim();
  if (params.isNativeEnv) {
    const nativeCode = String(params.secretStore.getSecret(SECRET_KEY_PENDING_MIGRATION_CODE) || '').trim();
    if (nativeCode) {
      newCode = nativeCode;
    }
  }

  return { newCode, meta };
}

export function clearPendingMigrationState(params: {
  isNativeEnv: boolean;
  secretStore: SecretStoreAdapter;
  removeMetaStorage: () => void;
}): void {
  if (params.isNativeEnv) {
    try {
      params.secretStore.removeSecret(SECRET_KEY_PENDING_MIGRATION_CODE);
    } catch {
      // ignore
    }
  }
  try {
    params.removeMetaStorage();
  } catch {
    // ignore
  }
}

/**
 * 异步持久化待迁移新口令：原生端必须等待硬件存储真实返回 true 且回读一致才返回成功。
 */
export async function persistPendingMigrationCodeAsync(params: {
  newCode: string;
  meta: PendingMigrationMeta;
  isNativeEnv: boolean;
  secretStore: AsyncSecretStoreAdapter;
  writeMetaStorage: (metaJson: string) => void;
}): Promise<boolean> {
  const code = String(params.newCode || '').trim();
  if (!code) return false;

  if (params.isNativeEnv) {
    const saved = await params.secretStore.setSecretAsync(SECRET_KEY_PENDING_MIGRATION_CODE, code);
    if (!saved) return false;
    const verified = String(
      (await params.secretStore.getSecretAsync(SECRET_KEY_PENDING_MIGRATION_CODE)) || ''
    ).trim();
    if (verified !== code) return false;
  }

  try {
    const safeMeta: PendingMigrationMeta = {
      oldSyncId: String(params.meta?.oldSyncId || ''),
      newSyncId: String(params.meta?.newSyncId || ''),
      createdAt: Number(params.meta?.createdAt) || Date.now()
    };
    params.writeMetaStorage(JSON.stringify(safeMeta));
  } catch {
    return false;
  }
  return true;
}

export async function hydratePendingMigrationStateAsync(params: {
  rawMetaJson: string | null;
  isNativeEnv: boolean;
  secretStore: AsyncSecretStoreAdapter;
  inMemoryCode?: string;
}): Promise<{ newCode: string; meta: PendingMigrationMeta | null }> {
  let meta: PendingMigrationMeta | null = null;
  if (params.rawMetaJson) {
    try {
      const parsed = JSON.parse(params.rawMetaJson);
      if (parsed && typeof parsed === 'object') {
        meta = {
          oldSyncId: String(parsed.oldSyncId || ''),
          newSyncId: String(parsed.newSyncId || ''),
          createdAt: Number(parsed.createdAt) || 0
        };
      }
    } catch {
      meta = null;
    }
  }

  let newCode = String(params.inMemoryCode || '').trim();
  if (params.isNativeEnv) {
    const nativeCode = String(
      (await params.secretStore.getSecretAsync(SECRET_KEY_PENDING_MIGRATION_CODE)) || ''
    ).trim();
    if (nativeCode) {
      newCode = nativeCode;
    }
  }

  return { newCode, meta };
}

export async function clearPendingMigrationStateAsync(params: {
  isNativeEnv: boolean;
  secretStore: AsyncSecretStoreAdapter;
  removeMetaStorage: () => void;
}): Promise<void> {
  if (params.isNativeEnv) {
    try {
      await params.secretStore.removeSecretAsync(SECRET_KEY_PENDING_MIGRATION_CODE);
    } catch {
      // ignore
    }
  }
  try {
    params.removeMetaStorage();
  } catch {
    // ignore
  }
}

/**
 * 异步切换并持久化新口令：原生端等待 Keystore / Keychain 写入与回读确认成功后才写入脱敏配置。
 */
export async function persistSwitchedSyncCodeAsync<T extends CloudSyncConfigLike>(params: {
  newCode: string;
  config: T;
  isNativeEnv: boolean;
  secretStore: AsyncSecretStoreAdapter;
  readStorage?: () => string | null;
  writeStorage: (json: string) => void;
}): Promise<boolean> {
  const code = String(params.newCode || '').trim();
  if (!code) return false;

  if (params.isNativeEnv) {
    const saved = await params.secretStore.setSecretAsync(SECRET_KEY_QUICK_SYNC_CODE, code);
    if (!saved) return false;
    const verified = String(
      (await params.secretStore.getSecretAsync(SECRET_KEY_QUICK_SYNC_CODE)) || ''
    ).trim();
    if (verified !== code) return false;
  }

  try {
    const sanitized = sanitizeCloudSyncConfigForStorage(params.config);
    if (params.isNativeEnv && params.readStorage) {
      retainLegacySecrets(sanitized, params.readStorage(), new Set([
        SECRET_KEY_WEBDAV_PASSWORD, SECRET_KEY_GITHUB_TOKEN
      ]));
    }
    params.writeStorage(JSON.stringify(sanitized));
  } catch {
    return false;
  }
  return true;
}
