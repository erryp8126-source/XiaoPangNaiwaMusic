export const OFFICIAL_TRIAL_ONLY_MESSAGE = '官方源仅提供试听，备用音源暂不可用';
export const ACCOUNT_PERMISSION_RESTRICTED_MESSAGE = '当前账号暂无该曲完整播放权限，备用音源暂不可用';
const DEFAULT_NO_SOURCE_MESSAGE = '这首歌暂无可用音源';
const DEFAULT_TIMEOUT_MESSAGE = '播放加载超时，请点击重试';

export type OfficialFailureEvidence = 'official-trial' | 'account-restricted' | null;
export type TerminalPlaybackFailureReason =
  | 'official-trial'
  | 'account-restricted'
  | 'no-source'
  | 'timeout';

export interface TerminalPlaybackFailureResolution {
  status: 'no-source' | 'timeout';
  reason: TerminalPlaybackFailureReason;
  message: string;
}

const RESTRICTED_CODES = new Set([301, 401, 403]);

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
  if (detail?.url && !isRestrictedPreview(detail, expectedDurationMs)) {
    return null;
  }
  if (detail && isRestrictedPreview(detail, expectedDurationMs)) {
    return 'official-trial';
  }
  const respCode = Number(responseData?.code);
  const detailCode = Number(detail?.code);
  const hasExplicitPermissionCode = RESTRICTED_CODES.has(respCode) || RESTRICTED_CODES.has(detailCode);
  const hasCannotListenReason = detail?.freeTrialPrivilege?.cannotListenReason != null;
  const fee = Number(detail?.fee);
  const hasUnpaidFeeFlag =
    (fee === 1 || fee === 4) &&
    detail?.payed !== undefined &&
    detail?.payed !== null &&
    Number(detail.payed) === 0;

  if (hasExplicitPermissionCode || hasCannotListenReason || hasUnpaidFeeFlag) {
    return 'account-restricted';
  }
  return null;
}

export function classifyOfficialResolveError(error: unknown): OfficialFailureEvidence {
  if (!error || typeof error !== 'object') return null;
  const err = error as {
    response?: {
      status?: unknown;
      data?: { code?: unknown };
    };
  };
  const httpStatus = Number(err.response?.status);
  const bodyCode = Number(err.response?.data?.code);
  if (httpStatus === 401 || httpStatus === 403 || RESTRICTED_CODES.has(bodyCode)) {
    return 'account-restricted';
  }
  return null;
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
  translate?: (key: string) => string;
}): TerminalPlaybackFailureResolution {
  if (params.outcome === 'timeout') {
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
