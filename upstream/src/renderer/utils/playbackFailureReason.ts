export const OFFICIAL_TRIAL_ONLY_MESSAGE = '官方源仅提供试听，备用音源暂不可用';
export const ACCOUNT_PERMISSION_RESTRICTED_MESSAGE = '当前账号暂无该曲完整播放权限，备用音源暂不可用';
export const LOGIN_EXPIRED_MESSAGE = '官方账号登录可能已失效，请检查账号状态；备用音源暂不可用';
export const OFFICIAL_UNAVAILABLE_MESSAGE = '官方源暂不可用，备用音源暂不可用';
const DEFAULT_NO_SOURCE_MESSAGE = '这首歌暂无可用音源';
const DEFAULT_TIMEOUT_MESSAGE = '播放加载超时，请点击重试';

export type OfficialFailureEvidence =
  | 'timeout'
  | 'official-trial'
  | 'account-restricted'
  | 'login-expired'
  | 'official-unavailable'
  | null;
export type TerminalPlaybackFailureReason =
  | 'migu-guest-restricted'
  | 'qq-login-expired'
  | 'official-trial'
  | 'account-restricted'
  | 'login-expired'
  | 'official-unavailable'
  | 'no-source'
  | 'timeout';

export interface TerminalPlaybackFailureResolution {
  status: 'no-source' | 'timeout';
  reason: TerminalPlaybackFailureReason;
  message: string;
}

const LOGIN_EXPIRED_CODES = new Set([301, 401]);

function classifyStatus(code: number, detailCode: number): OfficialFailureEvidence {
  if (LOGIN_EXPIRED_CODES.has(code) || LOGIN_EXPIRED_CODES.has(detailCode)) return 'login-expired';
  if (code === 403 || detailCode === 403) return 'official-unavailable';
  if (code === 408 || code === 504 || detailCode === 408 || detailCode === 504) return 'timeout';
  return null;
}

function defaultIsRestrictedAudioPreview(
  audio: { freeTrialInfo?: unknown; time?: unknown; dt?: unknown } | null | undefined,
  expectedMs = 0
): boolean {
  if (!audio) return false;
  if (audio.freeTrialInfo != null) return true;
  const actualMs = Number(audio.time);
  const targetMs = expectedMs || Number(audio.dt);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(targetMs) &&
    actualMs > 0 &&
    targetMs >= 90_000 &&
    actualMs * 100 < targetMs * 55
  );
}

export function classifyOfficialUrlResponse(
  responseData: any,
  expectedDurationMs = 0,
  isRestrictedPreview: (
    audio: { freeTrialInfo?: unknown; time?: unknown; dt?: unknown } | null | undefined,
    expectedMs?: number
  ) => boolean = defaultIsRestrictedAudioPreview
): OfficialFailureEvidence {
  const detail = Array.isArray(responseData?.data) ? responseData.data[0] : responseData?.data;
  const respCode = Number(responseData?.code);
  const detailCode = Number(detail?.code);
  // A rejected request can still include preview metadata. Prefer explicit
  // status codes over inferring a reason from a short clip.
  const status = classifyStatus(respCode, detailCode);
  if (status) return status;
  const preview = detail && isRestrictedPreview(detail, expectedDurationMs);
  if (detail?.url && !preview) return null;
  const rawCannotListen = detail?.freeTrialPrivilege?.cannotListenReason;
  const hasCannotListenReason =
    typeof rawCannotListen === 'number' &&
    Number.isInteger(rawCannotListen) &&
    rawCannotListen > 0;
  if (hasCannotListenReason || detailCode === -110) {
    return 'account-restricted';
  }
  return preview ? 'official-trial' : null;
}

export function classifyOfficialResolveError(error: unknown): OfficialFailureEvidence {
  if (!error || typeof error !== 'object') return null;
  const err = error as {
    code?: unknown;
    name?: unknown;
    response?: {
      status?: unknown;
      data?: { code?: unknown };
    };
  };
  if (err.code === 'ERR_CANCELED' || err.name === 'AbortError' || err.name === 'CanceledError') {
    return null;
  }
  const httpStatus = Number(err.response?.status);
  const bodyCode = Number(err.response?.data?.code);
  return classifyStatus(httpStatus, bodyCode) ??
    (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' ? 'timeout' : null);
}

function resolveLocalized(
  translate: ((key: string) => string) | undefined,
  key: string,
  fallback: string
): string {
  if (!translate) return fallback;
  try {
    const text = String(translate(key) ?? '').trim();
    return text && text !== key ? text : fallback;
  } catch {
    return fallback;
  }
}

export function resolveTerminalPlaybackFailure(params: {
  outcome: 'no-source' | 'timeout';
  officialEvidence: OfficialFailureEvidence;
  miguGuestRestricted?: boolean;
  qqLoginExpired?: boolean;
  translate?: (key: string) => string;
}): TerminalPlaybackFailureResolution {
  if (params.outcome === 'timeout' || params.officialEvidence === 'timeout') {
    return {
      status: 'timeout',
      reason: 'timeout',
      message: resolveLocalized(
        params.translate,
        'player.playbackFailure.timeout',
        DEFAULT_TIMEOUT_MESSAGE
      )
    };
  }
  if (params.qqLoginExpired) {
    return {
      status: 'no-source',
      reason: 'qq-login-expired',
      message: resolveLocalized(params.translate, 'player.playbackFailure.qqLoginExpired',
        'QQ 音乐授权已失效，请重新绑定后再试')
    };
  }
  if (!params.officialEvidence && params.miguGuestRestricted) {
    return {
      status: 'no-source',
      reason: 'migu-guest-restricted',
      message: resolveLocalized(params.translate, 'player.playbackFailure.miguGuestRestricted',
        '咪咕标记此版本有播放限制，可尝试其他版本或导入本地文件')
    };
  }
  if (params.officialEvidence === 'official-trial') {
    return {
      status: 'no-source',
      reason: 'official-trial',
      message: resolveLocalized(
        params.translate,
        'player.playbackFailure.officialTrial',
        OFFICIAL_TRIAL_ONLY_MESSAGE
      )
    };
  }
  if (params.officialEvidence === 'account-restricted') {
    return {
      status: 'no-source',
      reason: 'account-restricted',
      message: resolveLocalized(
        params.translate,
        'player.playbackFailure.accountRestricted',
        ACCOUNT_PERMISSION_RESTRICTED_MESSAGE
      )
    };
  }
  if (params.officialEvidence === 'login-expired') {
    return {
      status: 'no-source',
      reason: 'login-expired',
      message: resolveLocalized(
        params.translate,
        'player.playbackFailure.loginExpired',
        LOGIN_EXPIRED_MESSAGE
      )
    };
  }
  if (params.officialEvidence === 'official-unavailable') {
    return {
      status: 'no-source',
      reason: 'official-unavailable',
      message: resolveLocalized(
        params.translate,
        'player.playbackFailure.officialUnavailable',
        OFFICIAL_UNAVAILABLE_MESSAGE
      )
    };
  }
  return {
    status: 'no-source',
    reason: 'no-source',
    message: resolveLocalized(
      params.translate,
      'player.playbackFailure.noSource',
      DEFAULT_NO_SOURCE_MESSAGE
    )
  };
}
