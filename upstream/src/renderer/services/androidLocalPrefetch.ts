import {
  getAndroidLocalAuthToken,
  getAndroidLocalServerUrl,
  getAndroidMusicApiBaseUrl,
  getAndroidServerConfig,
  isAndroid,
  isIOSNativeEnv
} from '../utils/bridge/core';
import type { ResolvedCandidateAudio } from './playbackSourceCoordinator';

const LOOPBACK_ORIGIN_REGEX = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const LOCAL_TOKEN_REGEX = /^[A-Za-z0-9._~+/=-]{16,256}$/;
const NUMERIC_ID_REGEX = /^\d+$/;
const MIN_LOOKUP_TIMEOUT_MS = 50;
const MAX_LOOKUP_TIMEOUT_MS = 250;
const DEFAULT_LOOKUP_TIMEOUT_MS = 200;

export interface TrustedAndroidLocalMusicTarget {
  endpointUrl: string;
  origin: string;
  port: number;
  token: string;
}

export interface ExhaustedPyncmdPrefetchParams {
  id: string | number;
  name: string;
  artist: string;
  dt: number;
  source?: string;
}

export interface ExhaustedPyncmdPrefetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 严格校验当前确实运行在 Android App 且本机回环 HTTP 服务未配置自定义/外部音乐地址、
 * 端口与规范回环 URL 完全一致、会话令牌格式合法。
 */
export function resolveTrustedAndroidLocalMusicTarget(): TrustedAndroidLocalMusicTarget | null {
  if (typeof window === 'undefined') return null;
  if (!isAndroid() || isIOSNativeEnv()) return null;
  if ((window as unknown as { electron?: unknown }).electron) return null;
  if (typeof window.AlgerAndroid?.getServerConfig !== 'function') return null;

  let cfg;
  try {
    cfg = getAndroidServerConfig(true);
  } catch {
    return null;
  }
  if (!cfg || typeof cfg !== 'object') return null;
  if (cfg.mode !== 'local') return null;
  if (String(cfg.customMusicApiUrl ?? '').trim().length > 0) return null;

  const port = cfg.localPort;
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return null;
  }

  let localServerUrl: string;
  let musicApiBaseUrl: string;
  let token: string;
  try {
    localServerUrl = getAndroidLocalServerUrl();
    musicApiBaseUrl = getAndroidMusicApiBaseUrl();
    token = getAndroidLocalAuthToken();
  } catch {
    return null;
  }

  const localMatch = LOOPBACK_ORIGIN_REGEX.exec(localServerUrl);
  const musicMatch = LOOPBACK_ORIGIN_REGEX.exec(musicApiBaseUrl);
  if (!localMatch || !musicMatch) return null;
  if (localMatch[1] !== String(port) || musicMatch[1] !== String(port)) return null;
  if (musicApiBaseUrl !== localServerUrl) return null;

  if (
    typeof token !== 'string' ||
    typeof cfg.localToken !== 'string' ||
    token !== cfg.localToken ||
    !LOCAL_TOKEN_REGEX.test(token)
  ) {
    return null;
  }

  return {
    endpointUrl: `${localServerUrl}/music`,
    origin: localServerUrl,
    port,
    token
  };
}

function isSameTrustedTarget(
  expected: TrustedAndroidLocalMusicTarget,
  actual: TrustedAndroidLocalMusicTarget | null
): boolean {
  return Boolean(
    actual &&
      actual.origin === expected.origin &&
      actual.port === expected.port &&
      actual.token === expected.token &&
      actual.endpointUrl === expected.endpointUrl
  );
}

export function isTrustedAndroidLocalMusicServerActive(): boolean {
  return resolveTrustedAndroidLocalMusicTarget() !== null;
}

/**
 * 隔离的纯本机 fetch 通道：仅向受信任的 Android 本机 `http://127.0.0.1:<port>/music`
 * 读取一次性已验证 pyncmd 预取缓存；绝不经过 requestMusic 拦截器，绝不外发或回退远端。
 */
export async function fetchAndroidExhaustedPyncmdPrefetch(
  params: ExhaustedPyncmdPrefetchParams,
  options: ExhaustedPyncmdPrefetchOptions = {}
): Promise<ResolvedCandidateAudio | null> {
  if (options.signal?.aborted) return null;

  const cleanId = String(params?.id ?? '').trim();
  const name = String(params?.name ?? '').trim();
  const artist = String(params?.artist ?? '').trim();
  const dt = Number(params?.dt ?? 0);
  const rawSource = String(params?.source ?? '').trim().toLowerCase();
  if (
    !NUMERIC_ID_REGEX.test(cleanId) ||
    !name ||
    !artist ||
    !Number.isFinite(dt) ||
    dt <= 0 ||
    (rawSource && rawSource !== 'netease')
  ) {
    return null;
  }

  const target = resolveTrustedAndroidLocalMusicTarget();
  if (!target) return null;

  const fetchFn =
    options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (typeof fetchFn !== 'function') return null;

  const searchParams = new URLSearchParams();
  searchParams.set('id', cleanId);
  searchParams.set('name', name);
  searchParams.set('artist', artist);
  searchParams.set('dt', String(Math.round(dt)));
  searchParams.set('sources', 'pyncmd');
  searchParams.set('exhaustedPrefetchCacheOnly', '1');
  if (rawSource === 'netease') {
    searchParams.set('source', 'netease');
  }

  const requestUrl = `${target.endpointUrl}?${searchParams.toString()}`;
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== String(target.port) ||
    parsed.pathname !== '/music' ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.searchParams.has('token')
  ) {
    return null;
  }

  const boundedTimeoutMs = Math.min(
    MAX_LOOKUP_TIMEOUT_MS,
    Math.max(
      MIN_LOOKUP_TIMEOUT_MS,
      Number.isFinite(options.timeoutMs)
        ? Number(options.timeoutMs)
        : DEFAULT_LOOKUP_TIMEOUT_MS
    )
  );
  const localCtrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  let onLocalAbort: (() => void) | undefined;
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const abortRace = new Promise<null>((resolve) => {
    onLocalAbort = () => resolve(null);
    localCtrl.signal.addEventListener('abort', onLocalAbort, { once: true });
  });
  if (options.signal) {
    onCallerAbort = () => {
      if (!localCtrl.signal.aborted) localCtrl.abort();
    };
    if (options.signal.aborted) {
      clearTimer();
      if (onLocalAbort) localCtrl.signal.removeEventListener('abort', onLocalAbort);
      return null;
    }
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  timer = setTimeout(() => {
    timer = undefined;
    if (!localCtrl.signal.aborted) localCtrl.abort();
  }, boundedTimeoutMs);

  try {
    const work = (async (): Promise<ResolvedCandidateAudio | null> => {
      // 发出前最后一次确认本机服务 origin/port/token 与首次校验完全一致且未取消
      if (
        localCtrl.signal.aborted ||
        !isSameTrustedTarget(target, resolveTrustedAndroidLocalMusicTarget())
      ) {
        return null;
      }
      const resp = await fetchFn(requestUrl, {
        method: 'GET',
        headers: {
          'X-Alger-Token': target.token
        },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: localCtrl.signal
      });
      if (
        localCtrl.signal.aborted ||
        !resp ||
        !resp.ok ||
        resp.status !== 200 ||
        !isSameTrustedTarget(target, resolveTrustedAndroidLocalMusicTarget())
      ) {
        return null;
      }
      const body = await resp.json();
      if (
        localCtrl.signal.aborted ||
        body?.code !== 200 ||
        !isSameTrustedTarget(target, resolveTrustedAndroidLocalMusicTarget())
      ) {
        return null;
      }
      const resolved = body?.data;
      const platform = String(resolved?.platform || resolved?.source || '')
        .trim()
        .toLowerCase();
      if (
        !resolved?.url ||
        typeof resolved.url !== 'string' ||
        !/^https?:\/\//i.test(resolved.url) ||
        resolved.verified !== true ||
        resolved.fromCache !== true ||
        platform !== 'pyncmd'
      ) {
        return null;
      }
      return {
        url: resolved.url,
        source: 'pyncmd',
        strategy: 'unblockMusic',
        platform: 'pyncmd',
        br: Number(resolved.br) || 320000,
        size: Number(resolved.size) || 0,
        verified: true
      };
    })();
    void work.catch(() => {});
    return await Promise.race([work, abortRace]);
  } catch {
    return null;
  } finally {
    clearTimer();
    if (options.signal && onCallerAbort) {
      options.signal.removeEventListener('abort', onCallerAbort);
    }
    if (onLocalAbort) {
      localCtrl.signal.removeEventListener('abort', onLocalAbort);
    }
  }
}
