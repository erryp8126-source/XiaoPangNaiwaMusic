/**
 * 云同步传输层与响应体纯校验工具（零 DOM / 零 Vue 依赖，供 cloudSync Store 与自动化测试共享）
 * - W1: 严格校验 GitHub Gist truncated `raw_url` 必须是 `https://gist.githubusercontent.com`
 * - W2: 严格校验 WebDAV/自定义同步地址必须为 HTTPS（禁止静默过滤 http:// 后 fail-open 放行），
 *       校验 HTTP 200 响应体必须为有效 JSON 对象（阻止门户页 HTML / 异常文本被误判为空备份并覆写远端）
 */

export type SyncTransportProvider = 'quick' | 'webdav' | 'github';

export function isTrustedGithubGistRawUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'gist.githubusercontent.com') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;
    return true;
  } catch {
    return false;
  }
}

export function validateSyncHttpsServerUrl(
  rawUrl: unknown,
  label = '同步服务器地址'
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return { ok: false, reason: `${label}不能为空` };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: `${label}仅支持 HTTPS 协议，禁止明文 HTTP 传输凭据` };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: `${label}不允许在 URL 中内嵌账号密码` };
    }
    if (!parsed.hostname) {
      return { ok: false, reason: `${label}缺少有效主机名` };
    }
    return { ok: true, url: trimmed };
  } catch {
    return { ok: false, reason: `${label}格式无效，请填写合法的 HTTPS 地址` };
  }
}

export type RemoteJsonSnapshotParseResult =
  | { ok: true; snapshot: Record<string, any> | null }
  | { ok: false; statusCode?: number; errorCode?: string; rawMessage: string };

function isPlainJsonObject(value: unknown): value is Record<string, any> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function isSyncBackup(value: unknown): value is Record<string, any> {
  if (!isPlainJsonObject(value) || value.schema !== 'xiaopang-music-sync-v1' ||
      !Number.isSafeInteger(value.revision) || value.revision < 0 ||
      ['error', 'errors', 'errorCode'].some(key => key in value)) return false;
  const isId = (id: unknown) => typeof id === 'number' ? Number.isSafeInteger(id)
    : typeof id === 'string' && id.trim() !== '';
  for (const key of ['favoriteList', 'dislikeList']) {
    if (key in value && (!Array.isArray(value[key]) || !value[key].every(isId))) return false;
  }
  if ('customPlaylists' in value && (!Array.isArray(value.customPlaylists) ||
      !value.customPlaylists.every((list: unknown) => isPlainJsonObject(list) &&
        isId(list.id) && Array.isArray(list.tracks)))) return false;
  const blocks = ['playHistory', 'favoriteTrackSnapshots', 'listeningStats', 'preferences',
    'tombstones', 'itemTimestamps'];
  if (blocks.some(key => key in value && !isPlainJsonObject(value[key]))) return false;
  if (value.playHistory && Object.entries(value.playHistory).some(([name, items]) =>
      name.endsWith('History') && !Array.isArray(items))) return false;
  return [...blocks, 'favoriteList', 'dislikeList', 'customPlaylists'].some(key => key in value);
}

export function parseRemoteSyncJsonSnapshotResponse(params: {
  provider: 'webdav' | 'github';
  statusCode: number;
  body: unknown;
  allow404Empty?: boolean;
  errorText?: string;
}): RemoteJsonSnapshotParseResult {
  const { provider, statusCode, body, allow404Empty = false, errorText } = params;
  const label = provider === 'webdav' ? 'WebDAV' : 'GitHub';

  if (allow404Empty && statusCode === 404) {
    return { ok: true, snapshot: null };
  }
  if (statusCode === 401 || statusCode === 403) {
    return {
      ok: false,
      statusCode,
      rawMessage: errorText || `${label} GET HTTP ${statusCode}`
    };
  }
  if (statusCode !== 200) {
    return {
      ok: false,
      statusCode,
      rawMessage: errorText || `${label} GET HTTP ${statusCode}`
    };
  }

  let parsed: unknown = null;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) {
      return {
        ok: false,
        errorCode: 'unknown',
        rawMessage: `${label} 返回空响应体（HTTP 200），已中止同步以保护云端备份`
      };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        errorCode: 'unknown',
        rawMessage: `${label} 返回了非有效 JSON 数据（可能被网络认证页、代理或异常响应拦截），已中止同步以保护云端备份`
      };
    }
  } else if (body !== null && typeof body === 'object') {
    parsed = body;
  }

  if (!isSyncBackup(parsed)) {
    return {
      ok: false,
      errorCode: 'unknown',
      rawMessage: `${label} 返回的内容不是有效的同步备份，已中止同步以保护云端数据`
    };
  }

  return { ok: true, snapshot: parsed };
}

export interface NativeSyncHostEvaluation {
  ok: boolean;
  status: 'approved' | 'pending_confirmation' | 'rejected';
  pendingHosts: string[];
  rejectedUrls: string[];
  errorMessage?: string;
}

export function evaluateNativeSyncHostCheck(params: {
  activeRawUrls: string[];
  requireNonEmptyActiveUrls?: boolean;
  bridgeResponse?: {
    ok?: boolean;
    status?: string;
    pendingHosts?: unknown;
    rejectedUrls?: unknown;
  } | null;
  bridgeError?: unknown;
}): NativeSyncHostEvaluation {
  const cleanedActive = (params.activeRawUrls || [])
    .map((u) => String(u || '').trim())
    .filter(Boolean);

  const invalidUrls: string[] = [];
  for (const url of cleanedActive) {
    if (!validateSyncHttpsServerUrl(url).ok) {
      invalidUrls.push(url);
    }
  }
  if (invalidUrls.length > 0) {
    return {
      ok: false,
      status: 'rejected',
      pendingHosts: [],
      rejectedUrls: invalidUrls,
      errorMessage: '同步地址仅支持 HTTPS 协议，已拒绝非安全地址'
    };
  }
  if (params.requireNonEmptyActiveUrls && cleanedActive.length === 0) {
    return {
      ok: false,
      status: 'rejected',
      pendingHosts: [],
      rejectedUrls: [],
      errorMessage: '缺少有效的 HTTPS 同步服务器地址'
    };
  }
  if (params.bridgeError !== undefined && params.bridgeError !== null) {
    return {
      ok: false,
      status: 'rejected',
      pendingHosts: [],
      rejectedUrls: [],
      errorMessage: '原生同步域名校验失败，已中止同步以防越权放行'
    };
  }

  const res = params.bridgeResponse;
  if (!res || typeof res !== 'object') {
    return {
      ok: false,
      status: 'rejected',
      pendingHosts: [],
      rejectedUrls: [],
      errorMessage: '未收到有效的原生同步域名校验响应'
    };
  }

  const pendingHosts = Array.isArray(res.pendingHosts)
    ? res.pendingHosts.map((h) => String(h || '').trim()).filter(Boolean)
    : [];
  const rejectedUrls = Array.isArray(res.rejectedUrls)
    ? res.rejectedUrls.map((u) => String(u || '').trim()).filter(Boolean)
    : [];

  if (rejectedUrls.length > 0) {
    return {
      ok: false,
      status: 'rejected',
      pendingHosts,
      rejectedUrls,
      errorMessage: '同步地址未通过原生安全策略校验（仅支持公网 HTTPS）'
    };
  }

  const status = res.status || (pendingHosts.length === 0 ? 'approved' : 'pending_confirmation');
  if (status === 'approved' && pendingHosts.length === 0) {
    return {
      ok: true,
      status: 'approved',
      pendingHosts: [],
      rejectedUrls: []
    };
  }

  return {
    ok: false,
    status: status === 'rejected' ? 'rejected' : 'pending_confirmation',
    pendingHosts,
    rejectedUrls
  };
}
