import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { playbackSourceCoordinator } from '@/services/playbackSourceCoordinator';
import { qqBoundMidSessionCache } from '@/services/qqBoundMidCache';
import {
  getAndroidApiBaseUrl,
  getAndroidLocalAuthToken,
  getAndroidLocalServerUrl,
  getAndroidServerConfig,
  hasNativeSecretStore,
  isAndroid,
  isIOSNativeEnv,
  nativeSecureGetSecret,
  nativeSecureRemoveSecret,
  nativeSecureSetSecret
} from '@/utils/androidBridge';
import {
  BILIBILI_SECRET_KEY,
  type BoundPlatformProfile,
  MULTI_PLATFORM_PROFILE_STORAGE_KEY,
  normalizeQqUin,
  parseQqMusicCookieInput,
  QQMUSIC_SECRET_KEY
} from '@/utils/platformAuth';

export type QqRecoveryStatus =
  | 'idle'
  | 'checking'
  | 'bound'
  | 'recovered'
  | 'expired'
  | 'retryable_error'
  | 'missing_credential';

export interface QqBindResult {
  ok: boolean;
  persisted: boolean;
  secureStored: boolean;
  reason: string;
}

export interface QqUnbindResult {
  ok: boolean;
  secretRemoved: boolean;
  persisted: boolean;
  reason: string;
}

export interface QqRecoveryResult {
  status:
    | 'recovered'
    | 'already_bound'
    | 'skipped'
    | 'expired'
    | 'retryable_error'
    | 'missing_credential'
    | 'cancelled';
  verified: boolean;
  persisted: boolean;
  retryable: boolean;
  reason: string;
}

interface StoredPlatformMeta {
  bilibili: BoundPlatformProfile | null;
  qq: BoundPlatformProfile | null;
  qqManualUnbind?: boolean;
}

const LOOPBACK_ORIGIN_REGEX = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const LOCAL_AUTH_TOKEN_REGEX = /^[A-Za-z0-9._~+/=-]{16,256}$/;

const SAFE_VERIFY_REASONS = new Set([
  'auth_expired',
  'network_error',
  'rate_limited',
  'service_unavailable',
  'http_error',
  'invalid_response',
  'unknown_verify_code',
  'unverified_identity',
  'identity_mismatch',
  'untrusted_endpoint',
  'timeout'
]);

function isAndroidNativeOnly(): boolean {
  if (typeof window === 'undefined') return false;
  if (!isAndroid() || isIOSNativeEnv()) return false;
  if ((window as unknown as { electron?: unknown }).electron) return false;
  return true;
}

function isTrustedAndroidLocalAuthLoopback(): boolean {
  if (!isAndroidNativeOnly()) return false;
  if (typeof window.AlgerAndroid?.getServerConfig !== 'function') return false;
  let cfg;
  try {
    cfg = getAndroidServerConfig(true);
  } catch {
    return false;
  }
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.mode !== 'local') return false;
  if (String(cfg.customApiUrl ?? '').trim().length > 0) return false;
  if (String(cfg.customMusicApiUrl ?? '').trim().length > 0) return false;

  const port = cfg.localPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }

  let localServerUrl = '';
  let apiBaseUrl = '';
  let token = '';
  try {
    localServerUrl = getAndroidLocalServerUrl();
    apiBaseUrl = getAndroidApiBaseUrl();
    token = getAndroidLocalAuthToken();
  } catch {
    return false;
  }

  const localMatch = LOOPBACK_ORIGIN_REGEX.exec(localServerUrl);
  const apiMatch = LOOPBACK_ORIGIN_REGEX.exec(apiBaseUrl);
  if (!localMatch || !apiMatch) return false;
  if (localMatch[1] !== String(port) || apiMatch[1] !== String(port)) return false;
  if (apiBaseUrl !== localServerUrl) return false;

  return (
    typeof token === 'string' &&
    typeof cfg.localToken === 'string' &&
    token === cfg.localToken &&
    LOCAL_AUTH_TOKEN_REGEX.test(token)
  );
}

function readStoredProfiles(): StoredPlatformMeta {
  if (typeof localStorage === 'undefined') {
    return { bilibili: null, qq: null, qqManualUnbind: false };
  }
  try {
    const raw = localStorage.getItem(MULTI_PLATFORM_PROFILE_STORAGE_KEY);
    if (!raw) return { bilibili: null, qq: null, qqManualUnbind: false };
    const parsed = JSON.parse(raw);
    const normalize = (p: any): BoundPlatformProfile | null => {
      if (!p || typeof p !== 'object' || !p.uid) return null;
      return {
        uid: String(p.uid),
        nickname: String(p.nickname || ''),
        avatar: String(p.avatar || ''),
        isVip: Boolean(p.isVip),
        boundAt: Number(p.boundAt) || Date.now()
      };
    };
    return {
      bilibili: normalize(parsed?.bilibili),
      qq: normalize(parsed?.qq),
      qqManualUnbind: Boolean(parsed?.qqManualUnbind)
    };
  } catch {
    return { bilibili: null, qq: null, qqManualUnbind: false };
  }
}

function writeStoredProfiles(meta: StoredPlatformMeta): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    const payload: StoredPlatformMeta = {
      bilibili: meta.bilibili,
      qq: meta.qq,
      ...(meta.qqManualUnbind ? { qqManualUnbind: true } : {})
    };
    localStorage.setItem(MULTI_PLATFORM_PROFILE_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function readNativeOrSessionSecret(key: string, memoryFallback: string): string {
  if (memoryFallback) return memoryFallback;
  if (hasNativeSecretStore()) {
    const nativeSecret = nativeSecureGetSecret(key);
    if (nativeSecret) return nativeSecret;
  }
  return '';
}

function mapSafeRecoveryErrorReason(err: any): { expired: boolean; reason: string } {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'ERR_UNTRUSTED_LOOPBACK_ENDPOINT') {
    return { expired: false, reason: 'untrusted_endpoint' };
  }
  const status = Number(err?.response?.status ?? err?.status ?? 0);
  const data = err?.response?.data;
  const dataCode = Number(data?.code ?? 0);
  const rawReason = typeof data?.reason === 'string' ? data.reason.trim() : '';

  if (
    status === 401 ||
    dataCode === 401 ||
    Boolean(data?.authExpired) ||
    rawReason === 'auth_expired'
  ) {
    return { expired: true, reason: 'auth_expired' };
  }
  if (rawReason && SAFE_VERIFY_REASONS.has(rawReason)) {
    return { expired: false, reason: rawReason };
  }
  if (status === 429 || dataCode === 429) {
    return { expired: false, reason: 'rate_limited' };
  }
  if (status >= 500 || dataCode >= 500) {
    return { expired: false, reason: 'service_unavailable' };
  }
  const name = typeof err?.name === 'string' ? err.name : '';
  if (
    name === 'TimeoutError' ||
    /^(?:ETIMEDOUT|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return { expired: false, reason: 'timeout' };
  }
  return { expired: false, reason: 'network_error' };
}

/**
 * 第三方扩展平台（B 站 / QQ 音乐）独立账号绑定 Store：
 * - 非敏感展示资料仅存脱敏元信息，绝不把 SESSDATA / qm_keyst 等凭据落盘 localStorage
 * - 原生端（Android Keystore / iOS Keychain）加密托管全部 Cookie 凭据，Web 端仅驻留当前会话内存
 * - 任何绑定/解绑动作绝不影响网易云主账号登录态
 */
export const usePlatformAccountsStore = defineStore('platformAccounts', () => {
  const initialProfiles = readStoredProfiles();
  const bilibiliProfile = ref<BoundPlatformProfile | null>(initialProfiles.bilibili);
  const qqProfile = ref<BoundPlatformProfile | null>(initialProfiles.qq);
  const qqManuallyUnbound = ref<boolean>(Boolean(initialProfiles.qqManualUnbind));

  // Web/PWA 仅内存驻留，原生端由 SecureCredentialStore / Keychain 硬件加密托管
  const bilibiliSessionCookie = ref('');
  const qqSessionCookie = ref('');
  // 仅内存、不含任何身份信息的 QQ 绑定代次，用于即时隔离播放缓存与丢弃过期解析
  const qqBindGeneration = ref(0);

  const readRawAndroidQqSecret = (): string => {
    if (!isAndroidNativeOnly()) return '';
    return String(nativeSecureGetSecret(QQMUSIC_SECRET_KEY) || '').trim();
  };

  const qqHasStoredSecret = ref<boolean>(
    !qqManuallyUnbound.value &&
      Boolean(hasNativeSecretStore() && String(nativeSecureGetSecret(QQMUSIC_SECRET_KEY) || '').trim())
  );
  const qqProfilePersisted = ref<boolean>(Boolean(initialProfiles.qq?.uid));
  const qqRecoveryStatus = ref<QqRecoveryStatus>(
    !qqManuallyUnbound.value && qqProfile.value?.uid
      ? qqHasStoredSecret.value
        ? 'bound'
        : isAndroidNativeOnly()
          ? 'missing_credential'
          : 'idle'
      : 'idle'
  );
  const qqRecoveryReason = ref<string>(
    qqRecoveryStatus.value === 'missing_credential' ? 'missing_credential' : ''
  );
  const qqAutoRecoveryAttempted = ref<boolean>(false);
  let inFlightQqRecovery: Promise<QqRecoveryResult> | null = null;
  let inFlightQqRecoveryToken = 0;

  const persistProfiles = (): boolean =>
    writeStoredProfiles({
      bilibili: bilibiliProfile.value,
      qq: qqProfile.value,
      qqManualUnbind: qqManuallyUnbound.value
    });

  const getBilibiliCookie = (): string =>
    readNativeOrSessionSecret(BILIBILI_SECRET_KEY, bilibiliSessionCookie.value);

  const getQqCookie = (): string => {
    if (qqManuallyUnbound.value) return '';
    const secret = readNativeOrSessionSecret(QQMUSIC_SECRET_KEY, qqSessionCookie.value);
    if (hasNativeSecretStore() && Boolean(secret) !== qqHasStoredSecret.value) {
      qqHasStoredSecret.value = Boolean(secret);
    }
    return secret;
  };

  const isBilibiliBound = computed(() =>
    Boolean(
      bilibiliProfile.value?.uid &&
        (hasNativeSecretStore() || bilibiliSessionCookie.value || getBilibiliCookie())
    )
  );

  const isQqBound = computed(() => {
    if (qqManuallyUnbound.value || !qqProfile.value?.uid) return false;
    if (qqSessionCookie.value) return true;
    if (isAndroidNativeOnly()) {
      return Boolean(qqHasStoredSecret.value || readRawAndroidQqSecret());
    }
    return Boolean(hasNativeSecretStore() ? qqHasStoredSecret.value || getQqCookie() : getQqCookie());
  });

  const qqRecoveryRetryable = computed(
    () =>
      qqRecoveryStatus.value === 'retryable_error' ||
      (qqRecoveryStatus.value === 'recovered' && !qqProfilePersisted.value)
  );
  const qqNeedsReauth = computed(
    () =>
      qqRecoveryStatus.value === 'expired' ||
      qqRecoveryStatus.value === 'missing_credential'
  );

  const bindBilibili = (profile: Omit<BoundPlatformProfile, 'boundAt'>, cookie: string) => {
    const cleanCookie = String(cookie || '').trim();
    if (!cleanCookie) return;
    bilibiliSessionCookie.value = cleanCookie;
    if (hasNativeSecretStore()) {
      nativeSecureSetSecret(BILIBILI_SECRET_KEY, cleanCookie);
    }
    bilibiliProfile.value = {
      uid: String(profile.uid || ''),
      nickname: String(profile.nickname || '哔哩哔哩用户'),
      avatar: String(profile.avatar || ''),
      isVip: Boolean(profile.isVip),
      boundAt: Date.now()
    };
    persistProfiles();
  };

  const unbindBilibili = () => {
    bilibiliSessionCookie.value = '';
    if (hasNativeSecretStore()) {
      nativeSecureRemoveSecret(BILIBILI_SECRET_KEY);
    }
    bilibiliProfile.value = null;
    persistProfiles();
  };

  const bindQq = (profile: Omit<BoundPlatformProfile, 'boundAt'>, cookie: string): QqBindResult => {
    const cleanCookie = String(cookie || '').trim();
    const cleanUid = normalizeQqUin(profile?.uid);
    if (!cleanCookie) {
      return { ok: false, persisted: false, secureStored: false, reason: 'invalid_cookie' };
    }
    if (!cleanUid) {
      return { ok: false, persisted: false, secureStored: false, reason: 'invalid_uid' };
    }

    const parsedCookie = parseQqMusicCookieInput(cleanCookie);
    if (!parsedCookie.ok) {
      return { ok: false, persisted: false, secureStored: false, reason: 'invalid_cookie' };
    }
    const cookieNumericUid = normalizeQqUin(parsedCookie.uid);
    if (cookieNumericUid && cookieNumericUid !== cleanUid) {
      return { ok: false, persisted: false, secureStored: false, reason: 'identity_mismatch' };
    }
    const normalizedCookie = parsedCookie.normalizedCookie;

    let secureStored = false;
    if (hasNativeSecretStore()) {
      secureStored = Boolean(nativeSecureSetSecret(QQMUSIC_SECRET_KEY, normalizedCookie));
      if (!secureStored && isAndroidNativeOnly()) {
        // 严禁回退明文持久化，也不得假装绑定成功
        return {
          ok: false,
          persisted: false,
          secureStored: false,
          reason: 'secure_storage_write_failed'
        };
      }
    }

    qqManuallyUnbound.value = false;
    qqSessionCookie.value = normalizedCookie;
    qqHasStoredSecret.value = secureStored;
    qqProfile.value = {
      uid: cleanUid,
      nickname: String(profile.nickname || 'QQ 音乐用户').trim() || 'QQ 音乐用户',
      avatar: String(profile.avatar || ''),
      isVip: Boolean(profile.isVip),
      boundAt: Date.now()
    };
    qqBindGeneration.value += 1;
    qqBoundMidSessionCache.clear();
    playbackSourceCoordinator.bumpQqBindingContext();
    const persisted = persistProfiles();
    qqProfilePersisted.value = persisted;
    qqRecoveryStatus.value = 'bound';
    qqRecoveryReason.value = persisted ? 'bound' : 'profile_persist_failed';
    inFlightQqRecoveryToken += 1;
    inFlightQqRecovery = null;
    return {
      ok: true,
      persisted,
      secureStored,
      reason: persisted ? 'bound' : 'profile_persist_failed'
    };
  };

  const unbindQq = (): QqUnbindResult => {
    qqSessionCookie.value = '';
    qqProfilePersisted.value = false;
    qqManuallyUnbound.value = true;
    let secretRemoved = true;
    if (hasNativeSecretStore()) {
      secretRemoved = Boolean(nativeSecureRemoveSecret(QQMUSIC_SECRET_KEY));
      qqHasStoredSecret.value = secretRemoved
        ? false
        : Boolean(String(nativeSecureGetSecret(QQMUSIC_SECRET_KEY) || '').trim());
    } else {
      qqHasStoredSecret.value = false;
    }
    qqProfile.value = null;
    qqRecoveryStatus.value = 'idle';
    qqRecoveryReason.value = secretRemoved ? '' : 'secret_remove_failed';
    inFlightQqRecoveryToken += 1;
    inFlightQqRecovery = null;
    qqBindGeneration.value += 1;
    qqBoundMidSessionCache.clear();
    playbackSourceCoordinator.bumpQqBindingContext();
    const persisted = persistProfiles();
    return {
      ok: secretRemoved && persisted,
      secretRemoved,
      persisted,
      reason: !secretRemoved
        ? 'secret_remove_failed'
        : !persisted
          ? 'profile_persist_failed'
          : 'unbound'
    };
  };

  /**
   * 仅 Android 端显式调用的已保存 QQ 音乐授权恢复：
   * - 仅在资料缺失但 Android 系统安全存储存在历史凭据、且未被手动解绑时自动检查一次
   * - 严格限制带本地认证令牌的 Android loopback（/bind/qq/profile），绝不向云端/远端/自定义地址发送凭据
   * - 绝不把 Cookie / UID / URL / 原始异常写入日志、错误对象或持久化
   */
  const recoverQqAccountIfNeeded = async (
    options?: { manual?: boolean }
  ): Promise<QqRecoveryResult> => {
    const isManual = Boolean(options?.manual);
    if (!isAndroidNativeOnly()) {
      return {
        status: 'skipped',
        verified: false,
        persisted: false,
        retryable: false,
        reason: 'unsupported_platform'
      };
    }

    if (qqManuallyUnbound.value) {
      return {
        status: 'skipped',
        verified: false,
        persisted: false,
        retryable: false,
        reason: 'manually_unbound'
      };
    }

    const savedCookie = readRawAndroidQqSecret();
    qqHasStoredSecret.value = Boolean(savedCookie);

    if (qqProfile.value?.uid) {
      if (savedCookie) {
        const persisted = qqProfilePersisted.value ? true : persistProfiles();
        qqProfilePersisted.value = persisted;
        qqRecoveryStatus.value = persisted ? 'bound' : 'recovered';
        qqRecoveryReason.value = persisted ? '' : 'profile_persist_failed';
        return {
          status: 'already_bound',
          verified: false,
          persisted,
          retryable: !persisted,
          reason: persisted ? 'already_bound' : 'profile_persist_failed'
        };
      }
      qqRecoveryStatus.value = 'missing_credential';
      qqRecoveryReason.value = 'missing_credential';
      return {
        status: 'missing_credential',
        verified: false,
        persisted: false,
        retryable: false,
        reason: 'missing_credential'
      };
    }

    if (!savedCookie) {
      qqRecoveryStatus.value = 'idle';
      qqRecoveryReason.value = '';
      return {
        status: 'skipped',
        verified: false,
        persisted: false,
        retryable: false,
        reason: 'no_credential'
      };
    }

    if (inFlightQqRecovery) {
      return inFlightQqRecovery;
    }

    if (!isManual && qqAutoRecoveryAttempted.value) {
      return {
        status:
          qqRecoveryStatus.value === 'expired'
            ? 'expired'
            : qqRecoveryStatus.value === 'retryable_error'
              ? 'retryable_error'
              : 'skipped',
        verified: false,
        persisted: false,
        retryable: qqRecoveryStatus.value === 'retryable_error',
        reason: qqRecoveryReason.value || 'auto_already_attempted'
      };
    }

    const parsedCookie = parseQqMusicCookieInput(savedCookie);
    const savedUid = normalizeQqUin(parsedCookie.uid);
    if (!parsedCookie.ok || !savedUid) {
      qqAutoRecoveryAttempted.value = true;
      qqRecoveryStatus.value = 'expired';
      qqRecoveryReason.value = 'invalid_saved_cookie';
      return {
        status: 'expired',
        verified: false,
        persisted: false,
        retryable: false,
        reason: 'invalid_saved_cookie'
      };
    }

    if (!isTrustedAndroidLocalAuthLoopback()) {
      return {
        status: 'skipped',
        verified: false,
        persisted: false,
        retryable: true,
        reason: 'untrusted_endpoint'
      };
    }

    const genAtStart = qqBindGeneration.value;
    const coordGenAtStart = playbackSourceCoordinator.getQqBindingGeneration();
    const cookieAtStart = savedCookie;

    const isStillValidToApply = (): boolean =>
      isAndroidNativeOnly() &&
      !qqManuallyUnbound.value &&
      !qqProfile.value?.uid &&
      qqBindGeneration.value === genAtStart &&
      playbackSourceCoordinator.getQqBindingGeneration() === coordGenAtStart &&
      readRawAndroidQqSecret() === cookieAtStart;

    const finalizeCancelledRecovery = (): QqRecoveryResult => {
      if (qqRecoveryStatus.value === 'checking') {
        if (qqManuallyUnbound.value) {
          qqRecoveryStatus.value = 'idle';
          qqRecoveryReason.value = '';
        } else if (qqProfile.value?.uid) {
          qqRecoveryStatus.value = qqHasStoredSecret.value ? 'bound' : 'missing_credential';
          qqRecoveryReason.value = qqHasStoredSecret.value ? '' : 'missing_credential';
        } else {
          qqRecoveryStatus.value = 'retryable_error';
          qqRecoveryReason.value = 'generation_changed';
        }
      }
      const canRetry = !qqManuallyUnbound.value && !qqProfile.value?.uid;
      return {
        status: 'cancelled',
        verified: false,
        persisted: false,
        retryable: canRetry,
        reason: 'generation_changed'
      };
    };

    qqAutoRecoveryAttempted.value = true;
    qqRecoveryStatus.value = 'checking';
    qqRecoveryReason.value = '';

    const recoveryToken = ++inFlightQqRecoveryToken;
    const run: Promise<QqRecoveryResult> = (async (): Promise<QqRecoveryResult> => {
      try {
        const { verifyQqProfile } = await import('@/api/platformBind');
        if (!isStillValidToApply()) {
          return finalizeCancelledRecovery();
        }
        if (!isTrustedAndroidLocalAuthLoopback()) {
          qqRecoveryStatus.value = 'retryable_error';
          qqRecoveryReason.value = 'untrusted_endpoint';
          return {
            status: 'skipped',
            verified: false,
            persisted: false,
            retryable: true,
            reason: 'untrusted_endpoint'
          };
        }

        const resp: any = await verifyQqProfile(parsedCookie.normalizedCookie, {
          androidLocalLoopbackOnly: true
        });
        if (!isStillValidToApply()) {
          return finalizeCancelledRecovery();
        }

        const body = resp?.data;
        const bodyCode = Number(body?.code ?? 0);
        const bodyStatus = typeof body?.status === 'string' ? body.status.trim() : '';
        const bodyReason = typeof body?.reason === 'string' ? body.reason.trim() : '';

        if (
          bodyCode === 401 ||
          Boolean(body?.authExpired) ||
          bodyReason === 'auth_expired'
        ) {
          qqRecoveryStatus.value = 'expired';
          qqRecoveryReason.value = 'auth_expired';
          return {
            status: 'expired',
            verified: false,
            persisted: false,
            retryable: false,
            reason: 'auth_expired'
          };
        }

        const respProfile = body?.profile;
        const respUid = normalizeQqUin(respProfile?.uid);
        if (
          bodyCode === 200 &&
          bodyStatus === 'verified' &&
          body?.verified === true &&
          respProfile &&
          typeof respProfile === 'object' &&
          respUid &&
          respUid === savedUid
        ) {
          const recoveredProfile: BoundPlatformProfile = {
            uid: respUid,
            nickname: String(respProfile.nickname || '').trim() || 'QQ 音乐用户',
            avatar: String(respProfile.avatar || ''),
            isVip: Boolean(respProfile.isVip),
            boundAt: Date.now()
          };
          qqSessionCookie.value = parsedCookie.normalizedCookie;
          qqHasStoredSecret.value = true;
          qqProfile.value = recoveredProfile;
          qqBindGeneration.value += 1;
          qqBoundMidSessionCache.clear();
          playbackSourceCoordinator.bumpQqBindingContext();
          const persisted = persistProfiles();
          qqProfilePersisted.value = persisted;
          qqRecoveryStatus.value = 'recovered';
          qqRecoveryReason.value = persisted ? 'verified' : 'profile_persist_failed';
          return {
            status: 'recovered',
            verified: true,
            persisted,
            retryable: !persisted,
            reason: persisted ? 'verified' : 'profile_persist_failed'
          };
        }

        const safeReason =
          respUid && respUid !== savedUid
            ? 'identity_mismatch'
            : bodyReason && SAFE_VERIFY_REASONS.has(bodyReason)
              ? bodyReason
              : 'invalid_response';
        qqRecoveryStatus.value = 'retryable_error';
        qqRecoveryReason.value = safeReason;
        return {
          status: 'retryable_error',
          verified: false,
          persisted: false,
          retryable: true,
          reason: safeReason
        };
      } catch (err: any) {
        if (!isStillValidToApply()) {
          return finalizeCancelledRecovery();
        }
        const mapped = mapSafeRecoveryErrorReason(err);
        if (mapped.expired) {
          qqRecoveryStatus.value = 'expired';
          qqRecoveryReason.value = 'auth_expired';
          return {
            status: 'expired',
            verified: false,
            persisted: false,
            retryable: false,
            reason: 'auth_expired'
          };
        }
        qqRecoveryStatus.value = 'retryable_error';
        qqRecoveryReason.value = mapped.reason;
        return {
          status: 'retryable_error',
          verified: false,
          persisted: false,
          retryable: true,
          reason: mapped.reason
        };
      } finally {
        if (inFlightQqRecoveryToken === recoveryToken) {
          inFlightQqRecovery = null;
        }
      }
    })();

    inFlightQqRecovery = run;
    return run;
  };

  const retryQqRecovery = (): Promise<QqRecoveryResult> =>
    recoverQqAccountIfNeeded({ manual: true });

  const patchQqProfileDisplay = (uid: string, nickname: string, avatar?: string): boolean => {
    const cleanUid = normalizeQqUin(uid);
    const current = qqProfile.value;
    if (!cleanUid || !current || normalizeQqUin(current.uid) !== cleanUid) return false;
    const cleanNick = String(nickname || '').trim();
    if (!cleanNick || /^[?？\uFFFD\s]+$/.test(cleanNick)) return false;
    const nextAvatar =
      typeof avatar === 'string' && avatar.trim() ? avatar.trim() : current.avatar;
    qqProfile.value = {
      ...current,
      nickname: cleanNick,
      avatar: nextAvatar
    };
    const persisted = persistProfiles();
    if (persisted) {
      qqProfilePersisted.value = true;
    }
    return persisted;
  };

  return {
    bilibiliProfile,
    qqProfile,
    qqBindGeneration,
    qqManuallyUnbound,
    qqRecoveryStatus,
    qqRecoveryReason,
    qqRecoveryRetryable,
    qqNeedsReauth,
    isBilibiliBound,
    isQqBound,
    getBilibiliCookie,
    getQqCookie,
    bindBilibili,
    unbindBilibili,
    bindQq,
    unbindQq,
    patchQqProfileDisplay,
    recoverQqAccountIfNeeded,
    retryQqRecovery
  };
});
