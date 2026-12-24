import {
  getAndroidApiBaseUrl,
  getAndroidLocalAuthToken,
  getAndroidLocalServerUrl,
  getAndroidServerConfig,
  isAndroid,
  isIOSNativeEnv
} from '@/utils/androidBridge';
import request from '@/utils/request';

const NO_AUTH_GUARD_PARAMS = { noLogin: true, noCookie: true };
const LOOPBACK_ORIGIN_REGEX = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const LOCAL_AUTH_TOKEN_REGEX = /^[A-Za-z0-9._~+/=-]{16,256}$/;

export function resolveTrustedAndroidLocalLoopbackConfig(): {
  baseURL: string;
  localToken: string;
} | null {
  if (typeof window === 'undefined') return null;
  if (!isAndroid() || isIOSNativeEnv() || (window as unknown as { electron?: unknown }).electron) {
    return null;
  }
  if (typeof window.AlgerAndroid?.getServerConfig !== 'function') return null;

  let cfg;
  try {
    cfg = getAndroidServerConfig(true);
  } catch {
    return null;
  }
  if (!cfg || typeof cfg !== 'object') return null;
  if (cfg.mode !== 'local') return null;
  if (String(cfg.customApiUrl ?? '').trim().length > 0) return null;
  if (String(cfg.customMusicApiUrl ?? '').trim().length > 0) return null;

  const port = cfg.localPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  let localServerUrl = '';
  let apiBaseUrl = '';
  let localToken = '';
  try {
    localServerUrl = getAndroidLocalServerUrl();
    apiBaseUrl = getAndroidApiBaseUrl();
    localToken = getAndroidLocalAuthToken();
  } catch {
    return null;
  }

  const localMatch = LOOPBACK_ORIGIN_REGEX.exec(localServerUrl);
  const apiMatch = LOOPBACK_ORIGIN_REGEX.exec(apiBaseUrl);
  if (!localMatch || !apiMatch) return null;
  if (localMatch[1] !== String(port) || apiMatch[1] !== String(port)) return null;
  if (apiBaseUrl !== localServerUrl) return null;

  if (
    typeof localToken !== 'string' ||
    typeof cfg.localToken !== 'string' ||
    localToken !== cfg.localToken ||
    !LOCAL_AUTH_TOKEN_REGEX.test(localToken)
  ) {
    return null;
  }

  return { baseURL: localServerUrl, localToken };
}

export interface BilibiliFavFolder {
  id: number;
  title: string;
  mediaCount: number;
}

export interface BilibiliFavResource {
  id: number;
  bvid: string;
  cid: number;
  title: string;
  cover: string;
  durationSec: number;
  authorName: string;
}

export interface QqBoundPlaylistSummary {
  tid: string;
  name: string;
  cover: string;
  songCount: number;
}

export interface QqBoundPlaylistTrack {
  id: number;
  mid: string;
  name: string;
  artists: Array<{ id: number; name: string }>;
  albumName: string;
  albumMid: string;
  durationMs: number;
  picUrl: string;
}

export function generateBilibiliQr() {
  return request.get('/bind/bilibili/qr/generate', {
    params: { ...NO_AUTH_GUARD_PARAMS },
    noRetry: true
  } as any);
}

export function pollBilibiliQr(qrcodeKey: string) {
  return request.post(
    '/bind/bilibili/qr/poll',
    { qrcode_key: qrcodeKey },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function fetchBilibiliNav(cookie: string) {
  return request.post(
    '/bind/bilibili/nav',
    { cookie },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function fetchBilibiliFavFolders(uid: string, cookie: string) {
  return request.post(
    '/bind/bilibili/fav/folders',
    { uid, cookie },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function fetchBilibiliFavResources(
  mediaId: number | string,
  pn: number,
  ps: number,
  cookie: string
) {
  return request.post(
    '/bind/bilibili/fav/resources',
    { mediaId: String(mediaId), pn, ps, cookie },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function resolveBilibiliAudioUrl(params: {
  bvid: string;
  cid?: number | string;
  cookie?: string;
}) {
  return request.post(
    '/bind/bilibili/audio/resolve',
    {
      bvid: params.bvid,
      cid: params.cid ? String(params.cid) : '',
      cookie: params.cookie || ''
    },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

function buildTrustedAndroidLoopbackRequestConfig(
  options?: { androidLocalLoopbackOnly?: boolean }
): { ok: true; config: Record<string, any> } | { ok: false; error: any } {
  if (!options?.androidLocalLoopbackOnly) {
    return {
      ok: true,
      config: {
        params: { ...NO_AUTH_GUARD_PARAMS },
        noRetry: true
      }
    };
  }
  const trusted = resolveTrustedAndroidLocalLoopbackConfig();
  if (!trusted) {
    const err: any = new Error('untrusted_endpoint');
    err.code = 'ERR_UNTRUSTED_LOOPBACK_ENDPOINT';
    return { ok: false, error: err };
  }
  return {
    ok: true,
    config: {
      params: { ...NO_AUTH_GUARD_PARAMS },
      noRetry: true,
      androidLocalLoopbackOnly: true,
      baseURL: trusted.baseURL,
      withCredentials: false,
      maxRedirects: 0,
      headers: {
        'X-Alger-Token': trusted.localToken
      }
    }
  };
}

export function generateQqQr(options?: { androidLocalLoopbackOnly?: boolean }) {
  const built = buildTrustedAndroidLoopbackRequestConfig(options);
  if (!built.ok) return Promise.reject(built.error);
  return request.get('/bind/qq/qr/generate', built.config as any);
}

export function pollQqQr(qrsig: string, options?: { androidLocalLoopbackOnly?: boolean }) {
  const built = buildTrustedAndroidLoopbackRequestConfig(options);
  if (!built.ok) return Promise.reject(built.error);
  return request.post('/bind/qq/qr/poll', { qrsig }, built.config as any);
}

export function verifyQqProfile(
  cookie: string,
  options?: { androidLocalLoopbackOnly?: boolean }
) {
  const built = buildTrustedAndroidLoopbackRequestConfig(options);
  if (!built.ok) return Promise.reject(built.error);
  return request.post('/bind/qq/profile', { cookie }, built.config as any);
}

export function fetchQqPlaylists(uid: string, cookie: string) {
  return request.post(
    '/bind/qq/playlists',
    { uid, cookie },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function fetchQqPlaylistDetail(tid: string, cookie: string) {
  return request.post(
    '/bind/qq/playlist/detail',
    { tid, cookie },
    { params: { ...NO_AUTH_GUARD_PARAMS }, noRetry: true } as any
  );
}

export function resolveQqBoundUnblockUrl(
  params: {
    name: string;
    artist?: string;
    dt?: number;
    mid?: string;
    cookie: string;
  },
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }
) {
  const safeTimeout =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(1000, Math.min(10000, Math.round(options.timeoutMs)))
      : 10000;
  return request.post(
    '/bind/qq/unblock',
    {
      name: params.name,
      artist: params.artist || '',
      dt: params.dt ? String(params.dt) : '0',
      ...(params.mid ? { mid: params.mid } : {}),
      cookie: params.cookie
    },
    {
      params: { ...NO_AUTH_GUARD_PARAMS },
      noRetry: true,
      timeout: safeTimeout,
      ...(options?.signal ? { signal: options.signal } : {})
    } as any
  );
}
