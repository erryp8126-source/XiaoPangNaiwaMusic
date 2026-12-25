import type { QqRecoveryStatus } from '@/store/modules/platformAccounts';
import { normalizeQqUin, parseQqMusicCookieInput } from '@/utils/platformAuth';

export interface QqAccountCardViewInput {
  isQqBound: boolean;
  qqProfile: { uid?: string; nickname?: string; avatar?: string } | null;
  qqRecoveryStatus: QqRecoveryStatus;
  qqRecoveryReason: string;
  qqRecoveryRetryable: boolean;
  qqNeedsReauth: boolean;
  qqManuallyUnbound: boolean;
}

export interface QqAccountCardViewState {
  title: string;
  badgeText: string | null;
  badgeTone: 'success' | 'info' | 'warning' | 'danger' | null;
  subtitle: string;
  primaryActionLabel: string;
  primaryActionDisabled: boolean;
  showRetryButton: boolean;
  retryButtonLabel: string;
  showRebindAction: boolean;
}

export type QqQrModalStatus =
  | 'loading'
  | 'waiting'
  | 'scanned'
  | 'expired'
  | 'rejected'
  | 'risk_control'
  | 'confirmed'
  | 'error';

export type QqPollFailureStage = 'poll' | 'callback' | 'verify';

export const QQ_POLL_TRANSIENT_MAX_RETRIES = 2;
export const QQ_POLL_TRANSIENT_RETRY_DELAY_MS = 800;
export const QQ_POLL_NORMAL_INTERVAL_MS = 2500;

export interface QqQrGenerateOutcome {
  ok: boolean;
  qrsig: string;
  qrImg: string;
  status: QqQrModalStatus;
  overlayLabel: string;
  message: string;
  reason: string;
}

export interface QqQrPollOutcome {
  status: QqQrModalStatus;
  stopPolling: boolean;
  confirmed: boolean;
  retryable: boolean;
  overlayLabel: string;
  message: string;
  reason: string;
  stage?: QqPollFailureStage;
  upstreamStatus?: number;
  autoRetrySameQr?: boolean;
  pollRejected403?: boolean;
  secondaryHint?: string;
  profile?: {
    uid: string;
    nickname: string;
    avatar: string;
  };
  cookie?: string;
}

export interface QqQrPollTransitionResult {
  action: 'continue' | 'retry_same_qr' | 'confirm' | 'stop';
  nextStatus: QqQrModalStatus;
  nextOverlayLabel: string;
  nextMessage: string;
  nextSecondaryHint: string;
  nextTransientRetries: number;
  delayMs: number;
  retryingSameQr: boolean;
  channelReady: boolean;
  pollRejected403: boolean;
}

export interface QqManualVerifyOutcome {
  ok: boolean;
  expired: boolean;
  retryable: boolean;
  reason: string;
  message: string;
  profile?: {
    uid: string;
    nickname: string;
    avatar: string;
  };
  cookie?: string;
}

export interface ScheduleAndroidQqRecoveryDeps {
  isAndroidNative: () => boolean;
  isLocalLoopbackReady: () => boolean;
  recover: () => Promise<unknown>;
  maxWaitAttempts?: number;
  retryDelayMs?: number;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

const VALID_QR_DATA_URL_REGEX = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const ALLOWED_QQ_POLL_STAGES = new Set<QqPollFailureStage>(['poll', 'callback', 'verify']);

export function parseSafeQqPollStage(raw: unknown): QqPollFailureStage | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim() as QqPollFailureStage;
  return ALLOWED_QQ_POLL_STAGES.has(trimmed) ? trimmed : undefined;
}

export function parseSafeUpstreamHttpStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  return raw >= 300 && raw <= 599 ? raw : undefined;
}

function formatSafeHttpCodeSuffix(upstreamStatus?: number): string {
  return upstreamStatus !== undefined ? `（HTTP ${upstreamStatus}）` : '';
}

export function shouldAutoRetrySameQqQrPoll(
  outcome: Pick<QqQrPollOutcome, 'status' | 'stage' | 'reason' | 'retryable' | 'upstreamStatus'>,
  options: { isAndroidNative: boolean }
): boolean {
  if (!options.isAndroidNative) return false;
  if (outcome.status !== 'error') return false;
  if (outcome.stage !== 'poll') return false;
  if (!outcome.retryable) return false;

  const r = outcome.reason;
  if (
    r === 'rate_limited' ||
    r === 'auth_expired' ||
    r === 'security_rejected' ||
    r === 'identity_mismatch' ||
    r === 'invalid_qrsig' ||
    r === 'untrusted_endpoint' ||
    r === 'qr_unsupported_or_download_required' ||
    r === 'unexpected_html' ||
    r === 'invalid_callback' ||
    r === 'unknown_pt_code' ||
    r === 'missing_auth_cookies'
  ) {
    return false;
  }

  const up = outcome.upstreamStatus;
  if (up !== undefined) {
    return up === 408 || (up >= 500 && up <= 599);
  }
  return r === 'network_error' || r === 'timeout';
}

export function resolveQqQrPollTransition(input: {
  outcome: QqQrPollOutcome;
  isAndroidNative: boolean;
  currentTransientRetries: number;
  maxTransientRetries?: number;
  previousStatus: QqQrModalStatus;
  currentChannelReady?: boolean;
}): QqQrPollTransitionResult {
  const { outcome, isAndroidNative, currentTransientRetries, previousStatus } = input;
  const maxRetries = Math.max(0, input.maxTransientRetries ?? QQ_POLL_TRANSIENT_MAX_RETRIES);
  const prevReady = input.currentChannelReady ?? !isAndroidNative;

  if (outcome.status === 'waiting' || outcome.status === 'scanned') {
    return {
      action: 'continue',
      nextStatus: outcome.status,
      nextOverlayLabel: outcome.overlayLabel,
      nextMessage: outcome.message,
      nextSecondaryHint: '',
      nextTransientRetries: 0,
      delayMs: QQ_POLL_NORMAL_INTERVAL_MS,
      retryingSameQr: false,
      channelReady: outcome.status === 'waiting' ? true : prevReady,
      pollRejected403: false
    };
  }

  if (outcome.confirmed && outcome.status === 'confirmed') {
    return {
      action: 'confirm',
      nextStatus: 'confirmed',
      nextOverlayLabel: '',
      nextMessage: outcome.message,
      nextSecondaryHint: '',
      nextTransientRetries: 0,
      delayMs: 0,
      retryingSameQr: false,
      channelReady: false,
      pollRejected403: false
    };
  }

  if (
    shouldAutoRetrySameQqQrPoll(outcome, { isAndroidNative }) &&
    currentTransientRetries < maxRetries
  ) {
    const keepStatus: QqQrModalStatus = previousStatus === 'scanned' ? 'scanned' : 'waiting';
    return {
      action: 'retry_same_qr',
      nextStatus: keepStatus,
      nextOverlayLabel: keepStatus === 'scanned' ? '已扫码' : '',
      nextMessage: prevReady
        ? '扫码状态查询临时波动，正在自动重查...'
        : '正在检查 QQ 扫码通道…',
      nextSecondaryHint: '',
      nextTransientRetries: currentTransientRetries + 1,
      delayMs: QQ_POLL_TRANSIENT_RETRY_DELAY_MS,
      retryingSameQr: true,
      channelReady: prevReady,
      pollRejected403: false
    };
  }

  return {
    action: 'stop',
    nextStatus: outcome.status,
    nextOverlayLabel: outcome.overlayLabel,
    nextMessage: outcome.message,
    nextSecondaryHint: outcome.secondaryHint || '',
    nextTransientRetries: currentTransientRetries,
    delayMs: 0,
    retryingSameQr: false,
    channelReady: false,
    pollRejected403: Boolean(outcome.pollRejected403)
  };
}

export function formatMaskedQqUid(rawUid: string | null | undefined): string {
  const uid = normalizeQqUin(rawUid);
  if (!uid) return '';
  if (uid.length <= 5) {
    return `${uid[0]}***${uid[uid.length - 1]}`;
  }
  return `${uid.slice(0, 2)}***${uid.slice(-2)}`;
}

function classifyErrorReason(err: any, fallbackReason: string): string {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'ERR_UNTRUSTED_LOOPBACK_ENDPOINT') {
    return 'untrusted_endpoint';
  }
  const status = Number(err?.response?.status ?? err?.status ?? 0);
  const data = err?.response?.data;
  const dataCode = Number(data?.code ?? 0);
  const rawReason = typeof data?.reason === 'string' ? data.reason.trim() : '';

  if (status === 401 || dataCode === 401 || Boolean(data?.authExpired) || rawReason === 'auth_expired') {
    return 'auth_expired';
  }
  if (rawReason) {
    return rawReason;
  }
  if (status === 429 || dataCode === 429) {
    return 'rate_limited';
  }
  if (status >= 500 || dataCode >= 500) {
    return 'service_unavailable';
  }
  const name = typeof err?.name === 'string' ? err.name : '';
  if (
    name === 'TimeoutError' ||
    /^(?:ETIMEDOUT|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return 'timeout';
  }
  if (code === 'ERR_NETWORK' || status === 0) {
    return 'network_error';
  }
  return fallbackReason;
}

export function getQqAccountCardViewState(input: QqAccountCardViewInput): QqAccountCardViewState {
  const maskedUid = formatMaskedQqUid(input.qqProfile?.uid);
  const maskedPrefix = maskedUid ? `账号 ${maskedUid} · ` : '';
  const profileTitle = String(input.qqProfile?.nickname || '').trim() || 'QQ 音乐用户';

  if (input.qqRecoveryStatus === 'checking') {
    return {
      title: input.qqProfile?.uid ? profileTitle : 'QQ 音乐',
      badgeText: '核验中',
      badgeTone: 'info',
      subtitle: '正在核验本机已保存的 QQ 授权，不影响当前播放',
      primaryActionLabel: '核验中...',
      primaryActionDisabled: true,
      showRetryButton: false,
      retryButtonLabel: '重试核验',
      showRebindAction: false
    };
  }

  if (input.isQqBound) {
    if (input.qqRecoveryReason === 'profile_persist_failed') {
      return {
        title: profileTitle,
        badgeText: '资料未落盘',
        badgeTone: 'warning',
        subtitle: `${maskedPrefix}当前会话已恢复授权，但本地资料保存失败，下次启动可能需重新核验`,
        primaryActionLabel: '导入歌单',
        primaryActionDisabled: false,
        showRetryButton: input.qqRecoveryRetryable,
        retryButtonLabel: '重试保存',
        showRebindAction: false
      };
    }

    const isRecovered = input.qqRecoveryStatus === 'recovered';
    return {
      title: profileTitle,
      badgeText: isRecovered ? '已恢复' : '已绑定',
      badgeTone: 'success',
      subtitle: isRecovered
        ? `${maskedPrefix}已自动恢复本机授权，可用于歌单导入与音源匹配`
        : `${maskedPrefix}已授权，可用于歌单导入与音源匹配`,
      primaryActionLabel: '导入歌单',
      primaryActionDisabled: false,
      showRetryButton: false,
      retryButtonLabel: '重试核验',
      showRebindAction: false
    };
  }

  if (input.qqRecoveryStatus === 'retryable_error') {
    return {
      title: input.qqProfile?.uid ? profileTitle : 'QQ 音乐',
      badgeText: '暂未核验',
      badgeTone: 'warning',
      subtitle: '网络或服务暂时波动，已保留本机授权，可点击重试核验',
      primaryActionLabel: '手机 QQ 扫码',
      primaryActionDisabled: false,
      showRetryButton: true,
      retryButtonLabel: '重试核验',
      showRebindAction: true
    };
  }

  if (input.qqRecoveryStatus === 'expired') {
    return {
      title: input.qqProfile?.uid ? profileTitle : 'QQ 音乐',
      badgeText: '授权已过期',
      badgeTone: 'danger',
      subtitle: '本机 QQ 授权已过期，请使用手机 QQ 重新扫码绑定',
      primaryActionLabel: '重新扫码绑定',
      primaryActionDisabled: false,
      showRetryButton: false,
      retryButtonLabel: '重试核验',
      showRebindAction: true
    };
  }

  if (input.qqRecoveryStatus === 'missing_credential') {
    return {
      title: input.qqProfile?.uid ? profileTitle : 'QQ 音乐',
      badgeText: '缺少本机授权',
      badgeTone: 'danger',
      subtitle: '本机未找到有效 QQ 授权凭据，请使用手机 QQ 重新扫码绑定',
      primaryActionLabel: '重新扫码绑定',
      primaryActionDisabled: false,
      showRetryButton: false,
      retryButtonLabel: '重试核验',
      showRebindAction: true
    };
  }

  if (input.qqManuallyUnbound && input.qqRecoveryReason === 'secret_remove_failed') {
    return {
      title: 'QQ 音乐',
      badgeText: '清理异常',
      badgeTone: 'warning',
      subtitle: '已解绑当前账号，但系统安全存储清理异常；旧授权不会自动恢复，如需使用请重新扫码',
      primaryActionLabel: '手机 QQ 扫码',
      primaryActionDisabled: false,
      showRetryButton: false,
      retryButtonLabel: '重试核验',
      showRebindAction: true
    };
  }

  return {
    title: 'QQ 音乐',
    badgeText: null,
    badgeTone: null,
    subtitle: '使用手机 QQ 扫码绑定，可导入歌单并增强音源匹配',
    primaryActionLabel: '手机 QQ 扫码',
    primaryActionDisabled: false,
    showRetryButton: false,
    retryButtonLabel: '重试核验',
    showRebindAction: true
  };
}

export function evaluateQqQrGenerateResponse(res: any, err?: any): QqQrGenerateOutcome {
  if (err) {
    const reason = classifyErrorReason(err, 'network_error');
    const msgMap: Record<string, string> = {
      untrusted_endpoint: '当前非本机安全服务通道，暂不支持 QQ 扫码绑定，请切换回本地服务模式',
      timeout: '获取手机 QQ 二维码超时，请稍后重试',
      network_error: '网络连接异常，未能获取手机 QQ 二维码，请稍后重试',
      rate_limited: '请求过于频繁，请稍后再重新获取二维码',
      service_unavailable: 'QQ 扫码服务暂时不可用，请稍后重试'
    };
    return {
      ok: false,
      qrsig: '',
      qrImg: '',
      status: 'error',
      overlayLabel: '二维码获取失败',
      message: msgMap[reason] || '获取手机 QQ 二维码失败，请稍后重试',
      reason
    };
  }

  const body = res?.data;
  const code = Number(body?.code ?? 0);
  const payload = body?.data;
  const qrsig = typeof payload?.qrsig === 'string' ? payload.qrsig.trim() : '';
  const qrImg = typeof payload?.qrImg === 'string' ? payload.qrImg.trim() : '';

  if (code === 200 && qrsig && VALID_QR_DATA_URL_REGEX.test(qrImg)) {
    return {
      ok: true,
      qrsig,
      qrImg,
      status: 'waiting',
      overlayLabel: '',
      message: '请使用手机 QQ 扫码并确认授权（不是 QQ 音乐 App）',
      reason: 'ok'
    };
  }

  const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'invalid_qr_image';
  const msgMap: Record<string, string> = {
    network_error: '网络连接异常，未能获取手机 QQ 二维码，请稍后重试',
    rate_limited: '请求过于频繁，请稍后再重新获取二维码',
    service_unavailable: 'QQ 扫码服务暂时不可用，请稍后重试',
    qr_http_error: 'QQ 扫码服务响应异常，请稍后重试',
    invalid_qr_image: '二维码返回格式异常，请重新获取'
  };

  return {
    ok: false,
    qrsig: '',
    qrImg: '',
    status: 'error',
    overlayLabel: '二维码获取失败',
    message: msgMap[reason] || '获取手机 QQ 二维码失败，请重新获取',
    reason
  };
}

export function evaluateQqQrPollResponse(
  res: any,
  err: any,
  options: { isAndroidNative: boolean }
): QqQrPollOutcome {
  if (err) {
    const reason = classifyErrorReason(err, 'network_error');
    if (reason === 'untrusted_endpoint') {
      return {
        status: 'error',
        stopPolling: true,
        confirmed: false,
        retryable: false,
        overlayLabel: '通道不可用',
        message: '当前非本机安全服务通道，已中止本次授权，请切换回本地服务模式',
        reason
      };
    }
    const msgMap: Record<string, string> = {
      timeout: '扫码状态查询超时，请检查网络后重新获取二维码',
      network_error: '网络连接异常，暂无法确认扫码状态，请稍后重试',
      rate_limited: '查询过于频繁，请稍后重新获取二维码',
      service_unavailable: 'QQ 登录服务暂时不可用，请稍后重试'
    };
    return {
      status: 'error',
      stopPolling: true,
      confirmed: false,
      retryable: true,
      overlayLabel: '状态查询失败',
      message: msgMap[reason] || '扫码状态查询失败，请重新获取二维码',
      reason
    };
  }

  const body = res?.data;
  const status = typeof body?.status === 'string' ? body.status.trim() : 'error';
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  const stage = parseSafeQqPollStage(body?.stage);
  const upstreamStatus = parseSafeUpstreamHttpStatus(body?.upstreamStatus);
  const httpSuffix = formatSafeHttpCodeSuffix(upstreamStatus);

  if (status === 'waiting') {
    return {
      status: 'waiting',
      stopPolling: false,
      confirmed: false,
      retryable: false,
      overlayLabel: '',
      message: '请使用手机 QQ 扫码并确认授权（不是 QQ 音乐 App）',
      reason: 'waiting'
    };
  }

  if (status === 'scanned') {
    return {
      status: 'scanned',
      stopPolling: false,
      confirmed: false,
      retryable: false,
      overlayLabel: '已扫码',
      message: '已扫码，请在手机 QQ 上点击确认授权',
      reason: 'scanned'
    };
  }

  if (status === 'expired' || reason === 'qr_expired') {
    return {
      status: 'expired',
      stopPolling: true,
      confirmed: false,
      retryable: true,
      overlayLabel: '二维码已过期',
      message: '二维码已过期，请点击重新获取',
      reason: 'qr_expired'
    };
  }

  if (status === 'rejected' || reason === 'user_cancelled') {
    return {
      status: 'rejected',
      stopPolling: true,
      confirmed: false,
      retryable: true,
      overlayLabel: '已取消授权',
      message: '已在手机 QQ 中取消授权，如需绑定请重新获取二维码',
      reason: 'user_cancelled'
    };
  }

  if (status === 'risk_control' || reason === 'security_rejected') {
    return {
      status: 'risk_control',
      stopPolling: true,
      confirmed: false,
      retryable: false,
      overlayLabel: '安全校验未放行',
      message: `手机 QQ 安全校验拒绝了本次扫码请求${httpSuffix}，请稍后再试`,
      reason: 'security_rejected',
      ...(stage ? { stage } : {}),
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      autoRetrySameQr: false
    };
  }

  if (status === 'confirmed') {
    const rawCookie = typeof body?.cookie === 'string' ? body.cookie.trim() : '';
    const parsedCookie = parseQqMusicCookieInput(rawCookie);
    const respProfile = body?.profile;
    const profileUid = normalizeQqUin(respProfile?.uid);
    const cookieUid = normalizeQqUin(parsedCookie.uid);
    const verifiedOk = options.isAndroidNative ? body?.verified === true : true;
    const uidConsistent = Boolean(profileUid) && (!cookieUid || cookieUid === profileUid);

    if (
      verifiedOk &&
      parsedCookie.ok &&
      respProfile &&
      typeof respProfile === 'object' &&
      uidConsistent
    ) {
      return {
        status: 'confirmed',
        stopPolling: true,
        confirmed: true,
        retryable: false,
        overlayLabel: '',
        message: '扫码核验成功，正在保存授权...',
        reason: 'verified',
        profile: {
          uid: profileUid,
          nickname: String(respProfile.nickname || '').trim() || 'QQ 音乐用户',
          avatar: String(respProfile.avatar || '')
        },
        cookie: parsedCookie.normalizedCookie
      };
    }

    return {
      status: 'error',
      stopPolling: true,
      confirmed: false,
      retryable: true,
      overlayLabel: '未能确认身份',
      message: '未能确认 QQ 登录身份，请重新使用手机 QQ 扫码',
      reason: 'unverified_confirm',
      stage: 'verify',
      autoRetrySameQr: false
    };
  }

  if (stage === 'verify') {
    const verifyReason = reason || 'unknown_error';
    const verifyMap: Record<string, { overlay: string; message: string; retryable: boolean }> = {
      auth_expired: {
        overlay: '登录态已失效',
        message: `手机 QQ 已确认，但 QQ 音乐登录态已失效${httpSuffix}，请重新使用手机 QQ 扫码`,
        retryable: false
      },
      rate_limited: {
        overlay: '核验请求受限',
        message: `手机 QQ 已确认，QQ 音乐核验请求过于频繁${httpSuffix}。请稍后重试`,
        retryable: true
      },
      service_unavailable: {
        overlay: '核验服务暂不可用',
        message: `手机 QQ 已确认，QQ 音乐核验服务暂不可用${httpSuffix}。请稍后重试`,
        retryable: true
      },
      network_error: {
        overlay: '核验网络异常',
        message: '手机 QQ 已确认，但 QQ 音乐核验网络异常。请稍后重新扫码',
        retryable: true
      },
      timeout: {
        overlay: '核验超时',
        message: '手机 QQ 已确认，但 QQ 音乐核验超时。请稍后重新扫码',
        retryable: true
      },
      identity_mismatch: {
        overlay: '账号信息不一致',
        message: '手机 QQ 已确认，但核验返回的账号信息不一致，请重新使用手机 QQ 扫码',
        retryable: false
      },
      unverified_identity: {
        overlay: '暂未核验通过',
        message: `手机 QQ 已确认，QQ 音乐暂未核验通过${httpSuffix}。请稍后重试`,
        retryable: true
      },
      invalid_response: {
        overlay: '核验响应异常',
        message: `手机 QQ 已确认，QQ 音乐核验响应异常${httpSuffix}。请稍后重试`,
        retryable: true
      },
      unknown_verify_code: {
        overlay: '核验状态未确认',
        message: `手机 QQ 已确认，QQ 音乐暂未核验通过${httpSuffix}。请稍后重试`,
        retryable: true
      },
      http_error: {
        overlay: '暂未核验通过',
        message: `手机 QQ 已确认，QQ 音乐暂未核验通过${httpSuffix}。请稍后重试`,
        retryable: true
      }
    };
    const mapped = verifyMap[verifyReason];
    return {
      status: 'error',
      stopPolling: true,
      confirmed: false,
      retryable: mapped ? mapped.retryable : Boolean(body?.retryable ?? true),
      overlayLabel: mapped ? mapped.overlay : '暂未核验通过',
      message: mapped
        ? mapped.message
        : `手机 QQ 已确认，QQ 音乐暂未核验通过${httpSuffix}。请稍后重试`,
      reason: verifyReason,
      stage: 'verify',
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      autoRetrySameQr: false
    };
  }

  if (stage === 'callback') {
    const cbReason = reason || 'unknown_error';
    const cbMap: Record<string, { overlay: string; message: string; retryable: boolean }> = {
      missing_auth_cookies: {
        overlay: '回调凭据不完整',
        message: '授权回调未返回完整登录凭据，请重新使用手机 QQ 扫码',
        retryable: false
      },
      auth_expired: {
        overlay: '授权回调已失效',
        message: `授权回调已失效${httpSuffix}，请重新使用手机 QQ 扫码`,
        retryable: false
      },
      network_error: {
        overlay: '授权回调网络异常',
        message: '授权回调网络连接异常，请重新使用手机 QQ 扫码',
        retryable: true
      },
      rate_limited: {
        overlay: '授权回调繁忙',
        message: `授权回调请求过于频繁${httpSuffix}，请稍后重新扫码`,
        retryable: true
      },
      service_unavailable: {
        overlay: '授权回调暂不可用',
        message: `授权回调服务暂不可用${httpSuffix}，请稍后重新扫码`,
        retryable: true
      },
      http_error: {
        overlay: '授权回调异常',
        message: `授权回调响应异常${httpSuffix}，请重新使用手机 QQ 扫码`,
        retryable: upstreamStatus === 408
      }
    };
    const mapped = cbMap[cbReason];
    return {
      status: 'error',
      stopPolling: true,
      confirmed: false,
      retryable: mapped ? mapped.retryable : Boolean(body?.retryable ?? false),
      overlayLabel: mapped ? mapped.overlay : '授权回调异常',
      message: mapped ? mapped.message : `授权回调异常${httpSuffix}，请重新使用手机 QQ 扫码`,
      reason: cbReason,
      stage: 'callback',
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      autoRetrySameQr: false
    };
  }

  const errorMap: Record<string, { overlay: string; message: string; retryable: boolean }> = {
    qr_unsupported_or_download_required: {
      overlay: '当前通道受限',
      message: '当前扫码通道暂不支持或跳转至客户端下载页，请稍后重试',
      retryable: false
    },
    unexpected_html: {
      overlay: '返回格式异常',
      message: '登录服务返回了非预期页面，请重新获取二维码',
      retryable: true
    },
    invalid_callback: {
      overlay: '回调格式异常',
      message: '扫码回调格式异常，请重新获取二维码后重试',
      retryable: true
    },
    unknown_pt_code: {
      overlay: '状态无法识别',
      message: '扫码返回了无法识别的状态，请重新获取二维码',
      retryable: true
    },
    missing_auth_cookies: {
      overlay: '凭据不完整',
      message: '未获取到完整授权凭据，请重新使用手机 QQ 扫码',
      retryable: true
    },
    auth_expired: {
      overlay: '授权已失效',
      message: '本次授权已失效，请重新使用手机 QQ 扫码',
      retryable: true
    },
    network_error: {
      overlay: '网络异常',
      message:
        stage === 'poll'
          ? '扫码状态查询网络异常，请稍后重试'
          : '网络连接异常，未能确认扫码结果，请稍后重试',
      retryable: true
    },
    timeout: {
      overlay: '查询超时',
      message: '扫码状态查询超时，请稍后重试',
      retryable: true
    },
    rate_limited: {
      overlay: '请求过于频繁',
      message: `扫码状态查询过于频繁${httpSuffix}，请稍后再重新获取二维码`,
      retryable: true
    },
    service_unavailable: {
      overlay: '服务暂不可用',
      message: `扫码状态查询服务暂不可用${httpSuffix}，请稍后重试`,
      retryable: true
    },
    http_error: {
      overlay: '扫码查询异常',
      message: `扫码状态查询异常${httpSuffix}，请稍后重试`,
      retryable: true
    },
    empty_response: {
      overlay: '服务空响应',
      message: 'QQ 登录服务返回空响应，请稍后重试',
      retryable: true
    },
    invalid_response: {
      overlay: '响应无法核验',
      message: '暂无法核验本次登录结果，请稍后重试',
      retryable: true
    },
    unknown_verify_code: {
      overlay: '核验状态未知',
      message: '暂无法确认登录核验结果，请稍后重试',
      retryable: true
    },
    unverified_identity: {
      overlay: '未能确认身份',
      message: '暂无法确认当前登录身份，请稍后重试',
      retryable: true
    },
    identity_mismatch: {
      overlay: '账号信息不一致',
      message: '核验返回的账号信息不一致，请重新使用手机 QQ 扫码',
      retryable: true
    },
    invalid_qrsig: {
      overlay: '二维码已失效',
      message: '二维码参数已失效，请重新获取二维码',
      retryable: true
    }
  };

  const finalReason = reason || 'unknown_error';
  if (stage === 'poll' && upstreamStatus === 403) {
    return {
      status: 'error',
      stopPolling: true,
      confirmed: false,
      retryable: false,
      overlayLabel: '扫码查询被拒绝',
      message: 'QQ 拒绝了扫码状态查询（HTTP 403），本次无法绑定，无需重复扫码。',
      secondaryHint: '公开歌单可在「我的 → 导入歌单」粘贴分享链接',
      reason: finalReason,
      stage: 'poll',
      upstreamStatus: 403,
      autoRetrySameQr: false,
      pollRejected403: true
    };
  }
  const mapped = errorMap[finalReason];
  const retryable = mapped ? mapped.retryable : Boolean(body?.retryable ?? true);
  const outcome: QqQrPollOutcome = {
    status: 'error',
    stopPolling: true,
    confirmed: false,
    retryable,
    overlayLabel: mapped ? mapped.overlay : '扫码失败',
    message: mapped ? mapped.message : `扫码状态异常${httpSuffix}，请重新获取二维码`,
    reason: finalReason,
    ...(stage ? { stage } : {}),
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {})
  };
  outcome.autoRetrySameQr = shouldAutoRetrySameQqQrPoll(outcome, options);
  return outcome;
}

export function evaluateQqManualVerifyResponse(
  res: any,
  err: any,
  options: { expectedUid: string; fallbackCookie: string; isAndroidNative: boolean }
): QqManualVerifyOutcome {
  const expectedUid = normalizeQqUin(options.expectedUid);
  if (err) {
    const reason = classifyErrorReason(err, 'network_error');
    if (reason === 'auth_expired') {
      return {
        ok: false,
        expired: true,
        retryable: false,
        reason: 'auth_expired',
        message: '该会话凭据已过期，请使用手机 QQ 重新扫码绑定'
      };
    }
    const msgMap: Record<string, string> = {
      untrusted_endpoint: '当前非本机安全服务通道，暂不支持提交校验，请切换回本地服务模式',
      timeout: '核验超时，未改动现有绑定状态，请稍后重试',
      network_error: '网络连接异常，未改动现有绑定状态，请稍后重试',
      rate_limited: '核验请求过于频繁，请稍后重试',
      service_unavailable: '核验服务暂时不可用，未改动现有绑定状态，请稍后重试',
      unverified_identity: '暂无法确认该会话身份，请稍后重试',
      identity_mismatch: '核验返回的账号与输入不一致，请核对后重试',
      invalid_response: '核验返回格式异常，请稍后重试',
      unknown_verify_code: '核验返回状态未确认，请稍后重试'
    };
    return {
      ok: false,
      expired: false,
      retryable: reason !== 'untrusted_endpoint',
      reason,
      message: msgMap[reason] || '校验失败，未改动现有绑定状态，请稍后重试'
    };
  }

  const body = res?.data;
  const code = Number(body?.code ?? 0);
  const status = typeof body?.status === 'string' ? body.status.trim() : '';
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';

  if (code === 401 || Boolean(body?.authExpired) || reason === 'auth_expired') {
    return {
      ok: false,
      expired: true,
      retryable: false,
      reason: 'auth_expired',
      message: '该会话凭据已过期，请使用手机 QQ 重新扫码绑定'
    };
  }

  const respProfile = body?.profile;
  const respUid = normalizeQqUin(respProfile?.uid);
  const strictOk = options.isAndroidNative
    ? code === 200 && status === 'verified' && body?.verified === true && Boolean(respUid) && respUid === expectedUid
    : code === 200 && Boolean(respProfile && typeof respProfile === 'object') && Boolean(respUid || expectedUid);

  if (strictOk) {
    const finalUid = respUid || expectedUid;
    const rawCookie = typeof body?.cookie === 'string' && body.cookie.trim() ? body.cookie.trim() : options.fallbackCookie;
    const parsedFinal = parseQqMusicCookieInput(rawCookie);
    const finalCookie = parsedFinal.ok ? parsedFinal.normalizedCookie : options.fallbackCookie;
    return {
      ok: true,
      expired: false,
      retryable: false,
      reason: 'verified',
      message: '验证成功',
      profile: {
        uid: finalUid,
        nickname: String(respProfile?.nickname || '').trim() || 'QQ 音乐用户',
        avatar: String(respProfile?.avatar || '')
      },
      cookie: finalCookie
    };
  }

  if (respUid && expectedUid && respUid !== expectedUid) {
    return {
      ok: false,
      expired: false,
      retryable: true,
      reason: 'identity_mismatch',
      message: '核验返回的账号与输入不一致，未完成绑定'
    };
  }

  const msgMap: Record<string, string> = {
    invalid_cookie: '会话格式不完整，请核对后重试',
    unverified_identity: '暂无法确认该会话身份，请稍后重试',
    identity_mismatch: '核验返回的账号与输入不一致，未完成绑定',
    network_error: '网络连接异常，未改动现有绑定状态，请稍后重试',
    rate_limited: '核验请求过于频繁，请稍后重试',
    service_unavailable: '核验服务暂时不可用，未改动现有绑定状态，请稍后重试',
    invalid_response: '核验返回格式异常，请稍后重试',
    unknown_verify_code: '核验返回状态未确认，请稍后重试'
  };

  const finalReason = reason || 'unverified_response';
  return {
    ok: false,
    expired: false,
    retryable: finalReason !== 'invalid_cookie',
    reason: finalReason,
    message: msgMap[finalReason] || '未能确认 QQ 登录有效，请稍后重试'
  };
}

export function scheduleAndroidQqAutoRecovery(deps: ScheduleAndroidQqRecoveryDeps): {
  cancel: () => void;
} {
  if (!deps.isAndroidNative()) {
    return { cancel: () => {} };
  }

  const maxWaitAttempts = Math.max(1, deps.maxWaitAttempts ?? 8);
  const retryDelayMs = Math.max(50, deps.retryDelayMs ?? 600);
  const schedule = deps.scheduleTimer || ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelTimer = deps.clearTimer || ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  let cancelled = false;
  let triggered = false;
  let attempts = 0;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const tryRun = () => {
    timerId = null;
    if (cancelled || triggered) return;
    if (deps.isLocalLoopbackReady()) {
      triggered = true;
      void Promise.resolve()
        .then(() => deps.recover())
        .catch(() => {});
      return;
    }
    attempts += 1;
    if (attempts >= maxWaitAttempts) return;
    timerId = schedule(tryRun, retryDelayMs);
  };

  timerId = schedule(tryRun, 0);

  return {
    cancel: () => {
      cancelled = true;
      if (timerId !== null) {
        cancelTimer(timerId);
        timerId = null;
      }
    }
  };
}

export interface PlatformBindModalActionInput {
  platform: 'bilibili' | 'qq';
  show: boolean;
  qrStatus: QqQrModalStatus;
  hasQrImage: boolean;
  savingQr: boolean;
  qrChannelReady?: boolean;
  pollRejected403?: boolean;
}

export interface PlatformBindModalActionState {
  showQrImage: boolean;
  showChannelChecking: boolean;
  canSaveQr: boolean;
  canOpenClientApp: boolean;
  hideHelperButtons: boolean;
  showRefreshInTerminal: boolean;
  showQqScanGuide: boolean;
  qqScanHeadline: string;
  qqScanWarning: string;
  qqSameDeviceSteps: string;
  openClientLabel: string;
}

export interface QrSaveCompletionGuardInput {
  startedPlatform: 'bilibili' | 'qq';
  currentPlatform: 'bilibili' | 'qq';
  show: boolean;
  startedNonce: number;
  currentNonce: number;
  startedQrImg: string;
  currentQrImg: string;
  currentQrStatus: QqQrModalStatus;
  currentQrChannelReady?: boolean;
}

export function getPlatformBindModalActionState(
  input: PlatformBindModalActionInput
): PlatformBindModalActionState {
  if (input.platform !== 'qq') {
    return {
      showQrImage: Boolean(input.show && input.hasQrImage && input.qrStatus === 'waiting'),
      showChannelChecking: false,
      canSaveQr: Boolean(input.show && input.hasQrImage && !input.savingQr),
      canOpenClientApp: Boolean(input.show),
      hideHelperButtons: false,
      showRefreshInTerminal: true,
      showQqScanGuide: false,
      qqScanHeadline: '',
      qqScanWarning: '',
      qqSameDeviceSteps: '',
      openClientLabel: '打开哔哩哔哩'
    };
  }

  const channelReady = input.qrChannelReady !== false;
  const isPoll403 = Boolean(input.pollRejected403 && input.qrStatus === 'error');
  const isWaitingWithVerifiedQr = Boolean(
    input.show && input.qrStatus === 'waiting' && input.hasQrImage && channelReady
  );
  const isCheckingChannel = Boolean(
    input.show && input.qrStatus === 'waiting' && input.hasQrImage && !channelReady
  );
  const isScanned = Boolean(input.show && input.qrStatus === 'scanned');

  return {
    showQrImage: isWaitingWithVerifiedQr,
    showChannelChecking: isCheckingChannel,
    canSaveQr: Boolean(isWaitingWithVerifiedQr && !input.savingQr),
    canOpenClientApp: isWaitingWithVerifiedQr || isScanned,
    hideHelperButtons: isPoll403,
    showRefreshInTerminal: !isPoll403,
    showQqScanGuide: isWaitingWithVerifiedQr,
    qqScanHeadline: isWaitingWithVerifiedQr ? '请用手机 QQ（企鹅图标）扫码' : '',
    qqScanWarning: isWaitingWithVerifiedQr ? 'QQ 音乐内扫码可能打开下载页，无需下载' : '',
    qqSameDeviceSteps: isWaitingWithVerifiedQr
      ? '同机步骤：保存二维码 → 打开手机 QQ → 扫一扫 → 从相册选码（不同版本入口可能略有差异）'
      : '',
    openClientLabel: '打开手机 QQ'
  };
}

export function shouldShowQrSaveResultToast(input: QrSaveCompletionGuardInput): boolean {
  if (!input.show) return false;
  if (input.currentPlatform !== input.startedPlatform) return false;
  if (input.currentNonce !== input.startedNonce) return false;
  if (!input.startedQrImg || input.currentQrImg !== input.startedQrImg) return false;
  if (input.startedPlatform === 'qq') {
    return input.currentQrStatus === 'waiting' && input.currentQrChannelReady !== false;
  }
  return true;
}

export async function executePlatformBindSaveQrAction(deps: {
  getSnapshot: () => {
    platform: 'bilibili' | 'qq';
    show: boolean;
    qrStatus: QqQrModalStatus;
    qrImgUrl: string;
    savingQr: boolean;
    sessionNonce: number;
    qrChannelReady?: boolean;
    pollRejected403?: boolean;
  };
  setSaving: (saving: boolean) => void;
  saveQr: (filenamePrefix: string, dataUrl: string) => Promise<{ ok: boolean; message: string }>;
  onSuccess: (msg: string) => void;
  onError: (msg: string) => void;
}): Promise<'blocked' | 'stale' | 'success' | 'error'> {
  const start = deps.getSnapshot();
  const actionState = getPlatformBindModalActionState({
    platform: start.platform,
    show: start.show,
    qrStatus: start.qrStatus,
    hasQrImage: Boolean(start.qrImgUrl),
    savingQr: start.savingQr,
    qrChannelReady: start.qrChannelReady,
    pollRejected403: start.pollRejected403
  });
  if (!actionState.canSaveQr) {
    return 'blocked';
  }

  deps.setSaving(true);
  try {
    const result = await deps.saveQr(
      start.platform === 'bilibili' ? 'bilibili-bind-qr' : 'qqmusic-bind-qr',
      start.qrImgUrl
    );
    const after = deps.getSnapshot();
    const stillValid = shouldShowQrSaveResultToast({
      startedPlatform: start.platform,
      currentPlatform: after.platform,
      show: after.show,
      startedNonce: start.sessionNonce,
      currentNonce: after.sessionNonce,
      startedQrImg: start.qrImgUrl,
      currentQrImg: after.qrImgUrl,
      currentQrStatus: after.qrStatus,
      currentQrChannelReady: after.qrChannelReady
    });
    if (!stillValid) {
      return 'stale';
    }
    if (result.ok) {
      deps.onSuccess(result.message);
      return 'success';
    }
    deps.onError(result.message);
    return 'error';
  } finally {
    deps.setSaving(false);
  }
}

export function executePlatformBindOpenClientAction(deps: {
  getSnapshot: () => {
    platform: 'bilibili' | 'qq';
    show: boolean;
    qrStatus: QqQrModalStatus;
    qrImgUrl: string;
    savingQr: boolean;
    qrChannelReady?: boolean;
    pollRejected403?: boolean;
  };
  launchScheme: (schemeUrl: string) => void;
}): boolean {
  const snap = deps.getSnapshot();
  const actionState = getPlatformBindModalActionState({
    platform: snap.platform,
    show: snap.show,
    qrStatus: snap.qrStatus,
    hasQrImage: Boolean(snap.qrImgUrl),
    savingQr: snap.savingQr,
    qrChannelReady: snap.qrChannelReady,
    pollRejected403: snap.pollRejected403
  });
  if (!actionState.canOpenClientApp) {
    return false;
  }
  deps.launchScheme(snap.platform === 'bilibili' ? 'bilibili://' : 'mqqapi://');
  return true;
}

export interface QqWebLoginOutcome {
  ok: boolean;
  cancelled: boolean;
  reason: string;
  message: string;
  profile?: {
    uid: string;
    nickname: string;
    avatar: string;
  };
  cookie?: string;
}

export function shouldUseAndroidQqWebLogin(input: {
  platform: 'bilibili' | 'qq';
  isAndroidNative: boolean;
  supportsNativeQqWebLogin: boolean;
}): boolean {
  return input.platform === 'qq' && input.isAndroidNative && input.supportsNativeQqWebLogin;
}

export function evaluateQqWebLoginResult(raw: unknown): QqWebLoginOutcome {
  if (!raw || typeof raw !== 'object') {
    return {
      ok: false,
      cancelled: false,
      reason: 'invalid_response',
      message: 'QQ 官方登录页返回异常，请重试'
    };
  }
  const obj = raw as Record<string, unknown>;
  const status = String(obj.status || '').trim().toLowerCase();

  if (status === 'cancelled') {
    return {
      ok: false,
      cancelled: true,
      reason: 'cancelled',
      message: '已取消 QQ 音乐官方网页登录'
    };
  }

  if (status === 'unsupported') {
    return {
      ok: false,
      cancelled: false,
      reason: 'unsupported',
      message: '当前环境不支持原生 QQ 官方网页登录'
    };
  }

  if (status !== 'verified') {
    const rawMsg = typeof obj.message === 'string' ? obj.message.trim() : '';
    const hasSensitive = /(?:qm_keyst|qqmusic_key|p_skey|pt4_token|qrsig|cookie=)/i.test(rawMsg);
    return {
      ok: false,
      cancelled: false,
      reason: 'error',
      message: rawMsg && !hasSensitive && rawMsg.length <= 120 ? rawMsg : 'QQ 官方网页登录未完成，请重试'
    };
  }

  const parsedCookie = parseQqMusicCookieInput(typeof obj.cookie === 'string' ? obj.cookie : '');
  if (!parsedCookie.ok) {
    return {
      ok: false,
      cancelled: false,
      reason: 'invalid_cookie',
      message: '未能提取到完整的 QQ 音乐登录凭据，请重新登录后再试'
    };
  }

  const rawProfile =
    obj.profile && typeof obj.profile === 'object'
      ? (obj.profile as Record<string, unknown>)
      : null;
  const profileUid = normalizeQqUin(
    typeof rawProfile?.uid === 'string' || typeof rawProfile?.uid === 'number'
      ? String(rawProfile.uid)
      : ''
  );
  if (!profileUid || profileUid !== parsedCookie.uid) {
    return {
      ok: false,
      cancelled: false,
      reason: 'identity_mismatch',
      message: 'QQ 账号核验信息不一致，请重新登录后再试'
    };
  }

  const nickname =
    typeof rawProfile?.nickname === 'string' && rawProfile.nickname.trim()
      ? rawProfile.nickname.trim()
      : `QQ用户_${profileUid.slice(-4)}`;
  const avatar = typeof rawProfile?.avatar === 'string' ? rawProfile.avatar.trim() : '';

  return {
    ok: true,
    cancelled: false,
    reason: 'verified',
    message: 'QQ 音乐账号授权核验通过',
    profile: {
      uid: profileUid,
      nickname,
      avatar
    },
    cookie: parsedCookie.normalizedCookie
  };
}
