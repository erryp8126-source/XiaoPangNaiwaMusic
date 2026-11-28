/**
 * 云同步错误分类、敏感信息脱敏与自动同步失败计数状态机（零 DOM / 零 Vue 依赖）
 * - 统一划分 8 类错误：网络不通、账号或密码错误、解密失败、地址不被支持、操作太频繁、同步冲突、数据超限、未知错误
 * - 任何界面提示、原始错误展示与控制台日志均先脱敏口令/密码/Token/apikey
 * - 连续失败 3 次触发一次提示，后续不再重复弹窗；同步成功后清空失败状态
 * - 离线与“正在同步中”均不计为失败
 */

export type CloudSyncErrorCategory =
  | 'network'
  | 'auth'
  | 'decrypt'
  | 'unsupported_url'
  | 'rate_limit'
  | 'conflict'
  | 'payload_too_large'
  | 'unknown';

export interface ClassifiedSyncError {
  category: CloudSyncErrorCategory;
  title: string;
  reason: string;
  actionHint: string;
  rawDetail: string;
}

export interface SyncFailureState {
  lastFailureAt: number;
  lastFailureCategory: CloudSyncErrorCategory | '';
  lastFailureTitle: string;
  lastFailureReason: string;
  lastFailureActionHint: string;
  lastFailureRaw: string;
  consecutiveFailures: number;
  alertedStreak: boolean;
  waitingForNetwork: boolean;
}

export const INITIAL_SYNC_FAILURE_STATE: SyncFailureState = {
  lastFailureAt: 0,
  lastFailureCategory: '',
  lastFailureTitle: '',
  lastFailureReason: '',
  lastFailureActionHint: '',
  lastFailureRaw: '',
  consecutiveFailures: 0,
  alertedStreak: false,
  waitingForNetwork: false
};

export function redactSyncSecrets(
  rawText: unknown,
  activeSecrets: Array<string | undefined | null> = []
): string {
  let out = rawText === undefined || rawText === null ? '' : String(rawText);
  if (!out) return '';

  for (const secret of activeSecrets) {
    const clean = String(secret || '').trim();
    if (clean.length >= 4) {
      out = out.split(clean).join('[凭据已隐藏]');
    }
  }

  out = out
    .replace(/\bNAIWA-[A-Z0-9-]{4,32}\b/gi, '[口令已隐藏]')
    .replace(/(Authorization\s*[:=]\s*)(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1[凭据已隐藏]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{8,}/gi, '$1 [凭据已隐藏]')
    .replace(/\bsb_(?:publishable|secret)_[A-Za-z0-9_-]{8,}\b/gi, '[Key已隐藏]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[Token已隐藏]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[Token已隐藏]')
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[凭据已隐藏]@')
    .replace(/([?&](?:token|apikey|password|passphrase|secret|key|code|auth)=)[^&\s]+/gi, '$1[已隐藏]')
    .replace(/("?(?:password|passphrase|token|syncCode|apikey|customSupabaseAnonKey)"?\s*[:=]\s*"?)([^",\s}]+)("?)/gi, '$1[已隐藏]$3');

  return out;
}

export function classifyCloudSyncError(input: {
  statusCode?: number;
  errorCode?: string;
  rawMessage?: string;
  provider?: 'quick' | 'webdav' | 'github';
  isNativeEnv?: boolean;
  activeSecrets?: Array<string | undefined | null>;
}): ClassifiedSyncError {
  const status = typeof input.statusCode === 'number' ? input.statusCode : undefined;
  const code = String(input.errorCode || '').trim().toLowerCase();
  const provider = input.provider;
  const secrets = input.activeSecrets || [];
  const rawSafe = redactSyncSecrets(input.rawMessage || '', secrets).trim();
  const rawDetail =
    rawSafe || (status !== undefined ? `HTTP ${status}` : code || '未知同步异常');

  // 1. 地址不被支持
  if (
    code === 'unsupported_url' ||
    /Blocked non-allowlisted|Blocked unsafe|Blocked restricted|仅支持\s*HTTPS|Only HTTPS|Unsupported protocol|non-public resolved IP|CORS|跨域限制/i.test(
      rawSafe
    ) ||
    (!input.isNativeEnv && provider === 'webdav' && /Failed to fetch|Load failed/i.test(rawSafe)) ||
    (status === 403 && /Blocked/i.test(rawSafe))
  ) {
    const isWebdavCors = !input.isNativeEnv && provider === 'webdav' && /CORS|跨域限制|Failed to fetch/i.test(rawSafe);
    return {
      category: 'unsupported_url',
      title: '地址不被支持',
      reason: isWebdavCors
        ? '浏览器跨域策略限制直连该 WebDAV 服务'
        : '当前同步地址格式不被支持或被本地网络安全策略拦截',
      actionHint: isWebdavCors
        ? '网页版受浏览器跨域限制无法直连此 WebDAV，建议改用「一键口令云同步」或在 Android / iOS 客户端中使用。'
        : '请确认填写了公网可访问的 HTTPS 地址（不支持 HTTP、局域网/本机内网地址或未经保存的地址），修改保存后再重试。',
      rawDetail
    };
  }

  // 2. 同步冲突
  if (
    code === 'conflict' ||
    status === 409 ||
    /同步冲突|并发修改|conflict/i.test(rawSafe)
  ) {
    return {
      category: 'conflict',
      title: '同步冲突',
      reason: '多台设备几乎同时更新了云端记录',
      actionHint: '请稍等几秒后点击重试；若弹出合并选择框，选择「智能合并」可同时保留两端新增数据。',
      rawDetail
    };
  }

  // 3. 操作太频繁
  if (
    code === 'rate_limit_exceeded' ||
    status === 429 ||
    /rate_limit|too many|429|操作太频繁|频繁/i.test(rawSafe)
  ) {
    return {
      category: 'rate_limit',
      title: '操作太频繁',
      reason: '短时间内同步请求次数过多，触发了服务端限流保护',
      actionHint: '请等待约 1 分钟后再点击重试，避免连续多次手动触发同步。',
      rawDetail
    };
  }

  // 4. 数据超限
  if (
    code === 'payload_too_large' ||
    status === 413 ||
    /payload_too_large|524288|480KB|512KB|数据超限|体积.*上限|too large/i.test(rawSafe)
  ) {
    return {
      category: 'payload_too_large',
      title: '数据超限',
      reason: '加密后的同步数据超过云端单条记录 512KB 体积上限',
      actionHint: '建议在本地清理部分旧播放历史或较大自建歌单后重试，或改用 WebDAV / 本地加密备份。',
      rawDetail
    };
  }

  // 5. 解密失败
  if (
    code === 'decrypt' ||
    /解密失败|decrypt|OperationError|已废弃的旧版弱加密|数据包格式异常/i.test(rawSafe)
  ) {
    return {
      category: 'decrypt',
      title: '解密失败',
      reason: '无法用当前同步口令（或加密口令）解密云端数据',
      actionHint: '请检查同步口令或加密口令是否完整准确（区分字符 2-9 与 A-Z），确认后重试或重新输入正确口令。',
      rawDetail
    };
  }

  // 6. 账号或密码错误
  if (
    code === 'auth' ||
    status === 401 ||
    status === 403 ||
    /401|403|鉴权失败|认证失败|校验失败|Token\s*无效|Unauthorized|Forbidden|应用密码|anon.*key|缺少\s*gist/i.test(
      rawSafe
    )
  ) {
    const authReason =
      provider === 'webdav'
        ? 'WebDAV 账号或应用密码未通过验证'
        : provider === 'github'
          ? 'GitHub Token 无效、已过期或未勾选 gist 权限'
          : '云同步公开 Key 鉴权未通过';
    const authHint =
      provider === 'webdav'
        ? '请核对 WebDAV 服务器账号与应用密码（坚果云需使用「第三方应用密码」而非登录密码）。'
        : provider === 'github'
          ? '请检查或重新生成勾选 gist 权限的 GitHub Personal Access Token 并重新保存。'
          : '请检查自建 Supabase URL 与公开 anon/publishable key 是否匹配且未过期。';
    return {
      category: 'auth',
      title: '账号或密码错误',
      reason: authReason,
      actionHint: authHint,
      rawDetail
    };
  }

  // 7. 网络不通
  if (
    code === 'network' ||
    status === 0 ||
    (status !== undefined && status >= 502) ||
    /Failed to fetch|NetworkError|Load failed|AbortError|timeout|timed out|ETIMEDOUT|ECONN|ENOTFOUND|UnknownHost|Socket|Unable to resolve host|网络异常|网络不通|离线|offline|HTTP 50[234]/i.test(
      rawSafe
    )
  ) {
    return {
      category: 'network',
      title: '网络不通',
      reason: '无法连接同步服务器或网络请求超时',
      actionHint: '请检查当前 Wi-Fi、移动网络或代理设置是否畅通，联网恢复后再点击重试。',
      rawDetail
    };
  }

  // 8. 未知错误
  return {
    category: 'unknown',
    title: '未知错误',
    reason: rawSafe && rawSafe.length <= 80 ? rawSafe : '云同步过程中出现未预期的响应异常',
    actionHint: '可展开下方「查看原始错误信息」排查详情，或稍后点击重试。',
    rawDetail
  };
}

export type SyncFailureEvent =
  | { type: 'success' }
  | { type: 'offline' }
  | { type: 'busy' }
  | { type: 'failure'; error: ClassifiedSyncError; nowMs?: number; silent?: boolean };

export function reduceSyncFailureState(
  prev: SyncFailureState,
  event: SyncFailureEvent
): { state: SyncFailureState; shouldToast: boolean } {
  if (event.type === 'busy') {
    // “正在同步中”不算失败，不改变失败次数或等待联网状态
    return { state: prev, shouldToast: false };
  }

  if (event.type === 'offline') {
    return {
      state: {
        ...prev,
        waitingForNetwork: true
      },
      shouldToast: false
    };
  }

  if (event.type === 'success') {
    return {
      state: { ...INITIAL_SYNC_FAILURE_STATE },
      shouldToast: false
    };
  }

  const nextFailures = Math.max(0, Number(prev.consecutiveFailures) || 0) + 1;
  const shouldToast = event.silent !== false && nextFailures >= 3 && !prev.alertedStreak;
  const nextAlerted = Boolean(prev.alertedStreak || shouldToast);

  return {
    state: {
      lastFailureAt: Number(event.nowMs) || Date.now(),
      lastFailureCategory: event.error.category,
      lastFailureTitle: event.error.title,
      lastFailureReason: redactSyncSecrets(event.error.reason),
      lastFailureActionHint: redactSyncSecrets(event.error.actionHint),
      lastFailureRaw: redactSyncSecrets(event.error.rawDetail),
      consecutiveFailures: nextFailures,
      alertedStreak: nextAlerted,
      waitingForNetwork: false
    },
    shouldToast
  };
}
