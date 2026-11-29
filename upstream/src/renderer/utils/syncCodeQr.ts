/**
 * 本地二维码口令编解码与格式校验（零网络/零 DOM 依赖）
 * - 严格只允许唯一格式：`XPNW-SYNC:v1:<口令>`
 * - 拒绝网页链接（http/https）、裸口令、旧版本号或附带额外参数的字符串
 */

export const SYNC_CODE_QR_PREFIX = 'XPNW-SYNC:v1:';
const SCHEME_A_CODE_RE = /^NAIWA(?:-[2-9A-HJ-NP-Z]{4}){4}$/;

export interface SyncCodeQrParseResult {
  valid: boolean;
  code?: string;
  reason?: string;
}

function defaultSyncCodeCheck(normalized: string): { valid: boolean; reason?: string } {
  if (normalized.length > 64) {
    return { valid: false, reason: '同步口令长度不能超过 64 位' };
  }
  if (SCHEME_A_CODE_RE.test(normalized)) {
    const body = normalized.slice(6).replace(/-/g, '');
    if (new Set(body).size <= 3) {
      return { valid: false, reason: '口令重复字符过多，请确认二维码内容' };
    }
    return { valid: true };
  }
  const stripped = normalized.replace(/[-_]/g, '');
  if (stripped.length < 10) {
    return { valid: false, reason: '二维码中的口令有效字符少于 10 位' };
  }
  if (new Set(stripped).size <= 3) {
    return { valid: false, reason: '二维码中的口令过于简单，已拒绝导入' };
  }
  if (/^\d+$/.test(stripped)) {
    return { valid: false, reason: '不支持纯数字同步口令' };
  }
  if (!/[A-Z]/.test(stripped) || !/\d/.test(stripped)) {
    return { valid: false, reason: '同步口令格式无效（需同时包含字母和数字）' };
  }
  return { valid: true };
}

/**
 * 编码为仅含同步口令的本地二维码载荷：XPNW-SYNC:v1:<口令>
 */
export function encodeSyncCodeQrPayload(rawCode: string): string {
  const normalized = String(rawCode || '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
  if (!normalized || !defaultSyncCodeCheck(normalized).valid) {
    throw new Error('无效的同步口令，无法生成二维码');
  }
  return `${SYNC_CODE_QR_PREFIX}${normalized}`;
}

/**
 * 严格校验扫码所得文本，只接受 `XPNW-SYNC:v1:<口令>` 单一格式
 */
export function parseSyncCodeQrPayload(
  rawText: string,
  codeValidator?: (code: string) => { valid: boolean; reason?: string }
): SyncCodeQrParseResult {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { valid: false, reason: '未识别到有效二维码内容' };
  }
  if (!trimmed.startsWith(SYNC_CODE_QR_PREFIX)) {
    return {
      valid: false,
      reason: `二维码格式不匹配：仅支持以「${SYNC_CODE_QR_PREFIX}」开头的本应用同步二维码，已拒绝网址或其他格式内容`
    };
  }
  const body = trimmed.slice(SYNC_CODE_QR_PREFIX.length);
  if (!body || body.length > 64) {
    return { valid: false, reason: '二维码中的同步口令长度不合法' };
  }
  if (/\s/.test(body) || /[:/?&#]/.test(body) || !/^[\x21-\x7e]+$/.test(body)) {
    return { valid: false, reason: '二维码包含不支持的链接分隔符或非法字符' };
  }
  const normalized = body.toUpperCase();
  const check = (codeValidator || defaultSyncCodeCheck)(normalized);
  if (!check.valid) {
    return { valid: false, reason: check.reason || '二维码中的同步口令未通过强度校验' };
  }
  return { valid: true, code: normalized };
}
