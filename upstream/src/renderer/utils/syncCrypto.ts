/**
 * 同步口令客户端端到端加密工具（零知识设计 v3）
 * - v3：normalizedCode 经 PBKDF2-SHA256 (600,000 轮) 派生 256-bit 主密钥，再由 HKDF-SHA256 分别域隔离派生：
 *   - syncId（256-bit -> 64 位十六进制，兼容 schema.sql `^[a-f0-9]{64}$`）
 *   - AES-256-GCM 数据加密密钥
 * - 口令生成器：仅使用 CSPRNG 生成 80-bit 无取模偏差口令（NAIWA-XXXX-XXXX-XXXX-XXXX），不设弱随机或纯 JS KDF 兜底
 * - 兼容读取/兼容模式写回：仍支持按 legacySyncId (SHA-256) 与 v1/v2 PBKDF2 读取，兼容模式写回旧记录保持 v2 格式
 */

const MASTER_KDF_SALT_V3 = 'xiaopang-naiwa-master-kdf-v3';
const MASTER_KDF_ITERATIONS_V3 = 600000;
const HKDF_SALT_V3 = 'xiaopang-naiwa-hkdf-v3';
const HKDF_INFO_SYNC_ID_V3 = 'sync-id-v3';
const HKDF_INFO_AES_GCM_V3 = 'aes-256-gcm-v3';

const LEGACY_ID_DOMAIN_PREFIX = 'xiaopang-naiwa-sync-id-v1:';
const LEGACY_AES_SALT_TEXT = 'xiaopang-naiwa-aes-salt-v1';
const LEGACY_PBKDF2_ITERATIONS = 15000;
const V2_PBKDF2_ITERATIONS = 100000;

const FRIENDLY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 chars (2^5) -> 16 chars = 80 bits
const SCHEME_A_CODE_RE = /^NAIWA(?:-[2-9A-HJ-NP-Z]{4}){4}$/;

export const SYNC_MIGRATED_MARKER_SCHEMA = 'xiaopang-music-sync-migrated-v1';

/**
 * 规范化同步口令：去首尾空格、转大写、去除多余空白
 */
export function normalizeSyncCode(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

const COMMON_WEAK_CODES = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  '00000000',
  '11111111',
  '88888888',
  'PASSWORD',
  'PASSWORD123',
  'QWERTYUI',
  'QWERTY123',
  'ABCDEFGH',
  'XIAOPANG',
  'NAIWAMUSIC',
  'ALGERMUSIC'
]);

function stepDelta(prev: string, curr: string): number | null {
  const prevCode = prev.charCodeAt(0);
  const currCode = curr.charCodeAt(0);
  const prevIsDigit = prevCode >= 48 && prevCode <= 57;
  const currIsDigit = currCode >= 48 && currCode <= 57;
  if (prevIsDigit && currIsDigit) {
    const modDiff = (currCode - prevCode + 10) % 10;
    if (modDiff === 1) return 1; // 0->1..9->0 循环升序
    if (modDiff === 9) return -1; // 9->8..0->9 循环降序
    return null;
  }
  const prevIsLetter = prevCode >= 65 && prevCode <= 90;
  const currIsLetter = currCode >= 65 && currCode <= 90;
  if (prevIsLetter && currIsLetter) {
    const modDiff = (currCode - prevCode + 26) % 26;
    if (modDiff === 1) return 1;
    if (modDiff === 25) return -1;
    return null;
  }
  const rawDiff = currCode - prevCode;
  if (rawDiff === 1 || rawDiff === -1) return rawDiff;
  return null;
}

function isSequentialString(s: string): boolean {
  if (s.length < 4) return false;
  let allAsc = true;
  let allDesc = true;
  let currentRun = 1;
  let lastDir: number | null = null;
  let maxRun = 1;

  for (let i = 1; i < s.length; i++) {
    const dir = stepDelta(s[i - 1], s[i]);
    if (dir !== 1) allAsc = false;
    if (dir !== -1) allDesc = false;

    if (dir !== null && dir === lastDir) {
      currentRun += 1;
    } else if (dir !== null) {
      currentRun = 2;
      lastDir = dir;
    } else {
      currentRun = 1;
      lastDir = null;
    }
    if (currentRun > maxRun) maxRun = currentRun;
  }

  // 整串顺子/循环顺子（如 123456789012、098765432109、ABCDEFGHIJ）或包含 6 位以上连续顺子片段
  return allAsc || allDesc || maxRun >= 6;
}

/**
 * 校验同步口令强度：
 * - 统一要求去分隔符后至少 10 位，且同时包含字母与数字（或使用一键生成高熵口令）
 * - 拦截任意长度纯数字、循环数字顺子（如 123456789012）、重复字符及常见弱口令
 */
export function validateSyncCode(raw: string): { valid: boolean; reason?: string } {
  const normalized = normalizeSyncCode(raw);
  if (normalized.length > 64) {
    return { valid: false, reason: '同步口令长度不能超过 64 位' };
  }
  if (SCHEME_A_CODE_RE.test(normalized)) {
    const body = normalized.slice(6).replace(/-/g, '');
    if (new Set(body).size <= 3 || isSequentialString(body)) {
      return { valid: false, reason: '口令重复或连续字符过多，请重新生成高强度口令' };
    }
    return { valid: true };
  }
  const stripped = normalized.replace(/[-_]/g, '');
  if (stripped.length < 10) {
    return { valid: false, reason: '同步口令至少需要 10 位有效字符（且同时包含字母与数字，建议使用一键生成口令）' };
  }
  if (new Set(stripped).size <= 3) {
    return { valid: false, reason: '口令过于简单（重复字符过多），请换一个更复杂的口令' };
  }
  if (/^\d+$/.test(stripped)) {
    return { valid: false, reason: '不允许使用纯数字同步口令，请至少输入 10 位且同时包含字母与数字，或直接一键生成' };
  }
  if (
    COMMON_WEAK_CODES.has(stripped) ||
    /^(PASSWORD|QWERTY|ADMIN|XIAOPANG|ALGER)\d*$/.test(stripped) ||
    isSequentialString(stripped)
  ) {
    return { valid: false, reason: '口令过于常见或包含连续顺子字符，容易被猜中，请使用更强的口令' };
  }
  const hasLetter = /[A-Z]/.test(stripped);
  const hasDigit = /\d/.test(stripped);
  if (!hasLetter || !hasDigit) {
    return { valid: false, reason: '同步口令需至少 10 位且同时包含字母与数字，建议使用一键生成口令' };
  }
  return { valid: true };
}

function requireGetRandomValues(): Crypto {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('当前运行环境缺少安全随机数生成器（crypto.getRandomValues），无法生成高强度同步口令');
  }
  return crypto;
}

function requireSubtleCrypto(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('当前环境不支持 WebCrypto（crypto.subtle），请使用 HTTPS 网页或新版客户端进行云同步');
  }
  return crypto.subtle;
}

/**
 * 生成 80-bit 高熵专属同步口令（方案 A：NAIWA-XXXX-XXXX-XXXX-XXXX，32 字符字母表取 5-bit 掩码，零取模偏差）
 */
export function generateFriendlySyncCode(): string {
  const csprng = requireGetRandomValues();
  const randomBytes = new Uint8Array(16);
  csprng.getRandomValues(randomBytes);

  let raw = '';
  for (let i = 0; i < 16; i++) {
    raw += FRIENDLY_ALPHABET[randomBytes[i] & 0x1f];
  }
  return `NAIWA-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

interface V3DerivedSyncMaterial {
  syncId: string;
  aesKey: CryptoKey;
}

const MAX_V3_CACHE_ENTRIES = 4;
const v3MaterialCache = new Map<string, Promise<V3DerivedSyncMaterial>>();

async function deriveV3SyncMaterial(rawCode: string): Promise<V3DerivedSyncMaterial> {
  const subtle = requireSubtleCrypto();
  const normalized = normalizeSyncCode(rawCode);
  const cached = v3MaterialCache.get(normalized);
  if (cached) {
    return cached;
  }

  const pending = (async () => {
    const enc = new TextEncoder();
    const pbkdf2Base = await subtle.importKey(
      'raw',
      enc.encode(normalized),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const masterBits = await subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(MASTER_KDF_SALT_V3),
        iterations: MASTER_KDF_ITERATIONS_V3,
        hash: 'SHA-256'
      },
      pbkdf2Base,
      256
    );
    const hkdfKey = await subtle.importKey('raw', masterBits, 'HKDF', false, [
      'deriveBits',
      'deriveKey'
    ]);
    const hkdfSalt = enc.encode(HKDF_SALT_V3);
    const [syncIdBits, aesKey] = await Promise.all([
      subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: hkdfSalt,
          info: enc.encode(HKDF_INFO_SYNC_ID_V3)
        },
        hkdfKey,
        256
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: hkdfSalt,
          info: enc.encode(HKDF_INFO_AES_GCM_V3)
        },
        hkdfKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      )
    ]);

    return {
      syncId: bytesToHex(new Uint8Array(syncIdBits)),
      aesKey
    };
  })().catch((err) => {
    v3MaterialCache.delete(normalized);
    throw err;
  });

  if (v3MaterialCache.size >= MAX_V3_CACHE_ENTRIES) {
    const oldestKey = v3MaterialCache.keys().next().value;
    if (oldestKey !== undefined) {
      v3MaterialCache.delete(oldestKey);
    }
  }
  v3MaterialCache.set(normalized, pending);
  return pending;
}

/**
 * 派生 v3 安全同步 ID（PBKDF2-SHA256 600,000 轮 -> 主密钥 -> HKDF 派生 64 位十六进制）
 */
export async function deriveSyncId(rawCode: string): Promise<string> {
  const material = await deriveV3SyncMaterial(rawCode);
  return material.syncId;
}

/**
 * 派生旧版兼容 syncId（v1/v2 单次 SHA-256，仅用于读取/兼容写回旧记录与迁移期间 CAS 覆盖旧记录）
 */
export async function deriveLegacySyncId(rawCode: string): Promise<string> {
  const subtle = requireSubtleCrypto();
  const normalized = normalizeSyncCode(rawCode);
  const data = new TextEncoder().encode(`${LEGACY_ID_DOMAIN_PREFIX}${normalized}`);
  const buf = await subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(buf));
}

async function deriveLegacyAesKey(
  rawCode: string,
  iterations = V2_PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const subtle = requireSubtleCrypto();
  const normalized = normalizeSyncCode(rawCode);
  const enc = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    'raw',
    enc.encode(normalized),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode(LEGACY_AES_SALT_TEXT),
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 生成“已迁移”空标记（不含任何用户数据、不含新口令或新 syncId）
 */
export function createMigratedSyncMarker(migratedAt = Date.now()): string {
  return JSON.stringify({
    v: 3,
    schema: SYNC_MIGRATED_MARKER_SCHEMA,
    migratedAt
  });
}

/**
 * 判断服务端 payload 是否为旧口令“已迁移”空标记
 */
export function isMigratedSyncMarker(rawOrObj: unknown): boolean {
  let obj: any = rawOrObj;
  if (typeof rawOrObj === 'string') {
    const trimmed = rawOrObj.trim();
    if (!trimmed) return false;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  return Boolean(obj && typeof obj === 'object' && obj.schema === SYNC_MIGRATED_MARKER_SCHEMA);
}

/**
 * 使用 v3 密钥在端侧 AES-256-GCM 加密 JSON 字符串（PBKDF2 600,000 轮 + HKDF）
 */
export async function encryptSyncPayload(plainJson: string, rawCode: string): Promise<string> {
  const subtle = requireSubtleCrypto();
  const csprng = requireGetRandomValues();
  const bytes = new TextEncoder().encode(plainJson);
  const { aesKey } = await deriveV3SyncMaterial(rawCode);
  const iv = csprng.getRandomValues(new Uint8Array(12));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, bytes);
  return JSON.stringify({
    v: 3,
    kdf: 'pbkdf2-hkdf-v3',
    iter: MASTER_KDF_ITERATIONS_V3,
    enc: 'aes-gcm',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf))
  });
}

/**
 * 使用旧版 v2 密钥格式（PBKDF2 100,000 轮 + 旧固定盐）加密 JSON：
 * 严格仅用于在旧口令尚未迁移时的兼容模式写回旧记录。
 */
export async function encryptSyncPayloadV2(plainJson: string, rawCode: string): Promise<string> {
  const subtle = requireSubtleCrypto();
  const csprng = requireGetRandomValues();
  const bytes = new TextEncoder().encode(plainJson);
  const key = await deriveLegacyAesKey(rawCode, V2_PBKDF2_ITERATIONS);
  const iv = csprng.getRandomValues(new Uint8Array(12));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return JSON.stringify({
    v: 2,
    enc: 'aes-gcm',
    iter: V2_PBKDF2_ITERATIONS,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf))
  });
}

/**
 * 解密服务端返回的密文包（支持 v3 PBKDF2-600k+HKDF，及兼容读取 v1 15k / v2 100k）
 */
export async function decryptSyncPayload(envelopeStr: string, rawCode: string): Promise<string> {
  const subtle = requireSubtleCrypto();
  const envelope = JSON.parse(envelopeStr);
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('云端数据包格式异常');
  }

  if (isMigratedSyncMarker(envelope)) {
    throw new Error('该旧口令数据已迁移至新口令，已停止使用当前口令同步，请输入迁移后的新口令');
  }

  if (envelope.enc === 'aes-gcm' && envelope.iv && envelope.ct) {
    let key: CryptoKey;
    if (envelope.v === 3 || envelope.kdf === 'pbkdf2-hkdf-v3') {
      key = (await deriveV3SyncMaterial(rawCode)).aesKey;
    } else {
      const iter =
        typeof envelope.iter === 'number' && envelope.iter >= 10000 && envelope.iter <= 1000000
          ? envelope.iter
          : LEGACY_PBKDF2_ITERATIONS;
      key = await deriveLegacyAesKey(rawCode, iter);
    }
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plainBuf);
  }

  if (envelope.enc === 'xor-sha256' || envelope.schema === 'xiaopang-music-sync-v1') {
    throw new Error(
      '检测到已废弃的旧版弱加密或明文云端数据，出于安全策略已停止兼容解密。请在主设备生成新的强同步口令并重新上传同步。'
    );
  }

  throw new Error('无法解密云端数据，请确认同步口令是否正确');
}
