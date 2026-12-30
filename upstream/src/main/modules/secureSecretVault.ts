import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_CLOUD_SYNC_SECRET_KEYS = new Set<string>([
  'cloud_sync_github_token',
  'cloud_sync_webdav_password',
  'cloud_sync_quick_code',
  'cloud_sync_pending_migration_code',
  'bilibili_auth_cookie',
  'qqmusic_auth_cookie',
  'netease_auth_cookie'
]);

export const MAX_SECRET_VALUE_LENGTH = 4096;

export interface SecretCryptoBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecureSecretVault {
  isAvailable(): boolean;
  getSecret(key: string): string;
  setSecret(key: string, value: string): boolean;
  removeSecret(key: string): boolean;
}

interface StoredSecretEnvelope {
  version: number;
  entries: Record<string, string>;
}

/**
 * 纯文件系统 + 加解密抽象的桌面端敏感凭据保险箱。
 * 绝不在不可加密或异常场景下将任何明文凭据写入磁盘。
 */
export function createSecureSecretVault(options: {
  filePath: string;
  cryptoBackend: SecretCryptoBackend;
}): SecureSecretVault {
  const { filePath, cryptoBackend } = options;

  const isAvailable = (): boolean => {
    try {
      return Boolean(cryptoBackend.isEncryptionAvailable());
    } catch {
      return false;
    }
  };

  // null 表示无法安全读取或隔离，禁止按空保险箱继续写入。
  const readEntriesMap = (): Record<string, string> | null => {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      console.warn('无法读取凭据保险箱，已阻止覆盖');
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredSecretEnvelope>;
      if (
        parsed?.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object' ||
        Array.isArray(parsed.entries) ||
        Object.values(parsed.entries).some(value => typeof value !== 'string' || !value)
      ) {
        throw new Error('Invalid vault format');
      }
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (ALLOWED_CLOUD_SYNC_SECRET_KEYS.has(k) && typeof v === 'string' && v.length > 0) {
          clean[k] = v;
        }
      }
      // 早期桌面版用了不同的键名，下次写入时统一迁移密文。
      const legacy = parsed.entries.cloud_sync_quick_sync_code;
      if (!clean.cloud_sync_quick_code && typeof legacy === 'string' && legacy) {
        clean.cloud_sync_quick_code = legacy;
      }
      return clean;
    } catch {
      try {
        let stamp = Date.now();
        while (fs.existsSync(`${filePath}.corrupt-${stamp}`)) stamp++;
        fs.renameSync(filePath, `${filePath}.corrupt-${stamp}`);
        console.warn('凭据保险箱损坏或版本不兼容，已将原文件移至备份');
        return {};
      } catch {
        console.warn('无法备份异常的凭据保险箱，已阻止覆盖');
        return null;
      }
    }
  };

  const writeEntriesAtomically = (entries: Record<string, string>): boolean => {
    try {
      const keys = Object.keys(entries);
      if (keys.length === 0) {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
        return true;
      }
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload: StoredSecretEnvelope = { version: 1, entries };
      const tmpPath = `${filePath}.tmp.${randomUUID()}`;
      const fd = fs.openSync(tmpPath, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmpPath, filePath);
      } catch {
        fs.rmSync(tmpPath, { force: true });
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const getSecret = (key: string): string => {
    if (typeof key !== 'string' || !ALLOWED_CLOUD_SYNC_SECRET_KEYS.has(key)) {
      return '';
    }
    if (!isAvailable()) {
      return '';
    }
    const entries = readEntriesMap();
    const b64 = entries?.[key];
    if (!b64) return '';
    try {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 0) return '';
      const plain = cryptoBackend.decryptString(buf);
      return typeof plain === 'string' ? plain : '';
    } catch {
      return '';
    }
  };

  const removeSecret = (key: string): boolean => {
    if (typeof key !== 'string' || !ALLOWED_CLOUD_SYNC_SECRET_KEYS.has(key)) {
      return false;
    }
    const entries = readEntriesMap();
    if (!entries) return false;
    if (!Object.prototype.hasOwnProperty.call(entries, key)) {
      return true;
    }
    delete entries[key];
    return writeEntriesAtomically(entries);
  };

  const setSecret = (key: string, value: string): boolean => {
    if (typeof key !== 'string' || !ALLOWED_CLOUD_SYNC_SECRET_KEYS.has(key)) {
      return false;
    }
    if (typeof value !== 'string' || value.length > MAX_SECRET_VALUE_LENGTH) {
      return false;
    }
    if (value === '') {
      return removeSecret(key);
    }
    if (!isAvailable()) {
      return false;
    }
    try {
      const encryptedBuf = cryptoBackend.encryptString(value);
      if (!Buffer.isBuffer(encryptedBuf) || encryptedBuf.length === 0) {
        return false;
      }
      const entries = readEntriesMap();
      if (!entries) return false;
      entries[key] = encryptedBuf.toString('base64');
      return writeEntriesAtomically(entries);
    } catch {
      return false;
    }
  };

  return {
    isAvailable,
    getSecret,
    setSecret,
    removeSecret
  };
}
