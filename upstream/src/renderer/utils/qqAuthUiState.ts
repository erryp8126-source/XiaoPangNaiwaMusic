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
  profile?: {
    uid: string;
    nickname: string;
    avatar: string;
  };
  cookie?: string;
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
      message: '手机 QQ 安全校验拒绝了本次扫码请求，请稍后再试',
      reason: 'security_rejected'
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
      reason: 'unverified_confirm'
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
      message: '网络连接异常，未能确认扫码结果，请稍后重试',
      retryable: true
    },
    timeout: {
      overlay: '查询超时',
      message: '扫码状态查询超时，请稍后重试',
      retryable: true
    },
    rate_limited: {
      overlay: '请求过于频繁',
      message: '查询过于频繁，请稍后再重新获取二维码',
      retryable: true
    },
    service_unavailable: {
      overlay: '服务暂不可用',
      message: 'QQ 登录服务暂时不可用，请稍后重试',
      retryable: true
    },
    http_error: {
      overlay: '服务响应异常',
      message: 'QQ 登录状态查询异常，请稍后重试',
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

  const mapped = errorMap[reason];
  return {
    status: 'error',
    stopPolling: true,
    confirmed: false,
    retryable: mapped ? mapped.retryable : Boolean(body?.retryable ?? true),
    overlayLabel: mapped ? mapped.overlay : '扫码失败',
    message: mapped ? mapped.message : '扫码状态异常，请重新获取二维码',
    reason: reason || 'unknown_error'
  };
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
}

export interface PlatformBindModalActionState {
  canSaveQr: boolean;
  canOpenClientApp: boolean;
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
}

export function getPlatformBindModalActionState(
  input: PlatformBindModalActionInput
): PlatformBindModalActionState {
  if (input.platform !== 'qq') {
    return {
      canSaveQr: Boolean(input.show && input.hasQrImage && !input.savingQr),
      canOpenClientApp: Boolean(input.show),
      showQqScanGuide: false,
      qqScanHeadline: '',
      qqScanWarning: '',
      qqSameDeviceSteps: '',
      openClientLabel: '打开哔哩哔哩'
    };
  }

  const isWaitingWithQr = Boolean(
    input.show && input.qrStatus === 'waiting' && input.hasQrImage
  );
  const isScanned = Boolean(input.show && input.qrStatus === 'scanned');

  return {
    canSaveQr: Boolean(isWaitingWithQr && !input.savingQr),
    canOpenClientApp: isWaitingWithQr || isScanned,
    showQqScanGuide: isWaitingWithQr,
    qqScanHeadline: isWaitingWithQr ? '请用手机 QQ（企鹅图标）扫码' : '',
    qqScanWarning: isWaitingWithQr ? 'QQ 音乐内扫码可能打开下载页，无需下载' : '',
    qqSameDeviceSteps: isWaitingWithQr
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
    return input.currentQrStatus === 'waiting';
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
    savingQr: start.savingQr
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
      currentQrStatus: after.qrStatus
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
  };
  launchScheme: (schemeUrl: string) => void;
}): boolean {
  const snap = deps.getSnapshot();
  const actionState = getPlatformBindModalActionState({
    platform: snap.platform,
    show: snap.show,
    qrStatus: snap.qrStatus,
    hasQrImage: Boolean(snap.qrImgUrl),
    savingQr: snap.savingQr
  });
  if (!actionState.canOpenClientApp) {
    return false;
  }
  deps.launchScheme(snap.platform === 'bilibili' ? 'bilibili://' : 'mqqapi://');
  return true;
}
