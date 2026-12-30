import axios, { InternalAxiosRequestConfig } from 'axios';

import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { useUserStore } from '@/store/modules/user';
import {
  getAndroidApiBaseUrl,
  getAndroidLocalAuthToken,
  getAndroidLocalServerUrl,
  getAndroidServerConfig,
  isAndroid,
  isIOSNativeEnv
} from '@/utils/androidBridge';
import { ensureAndroidAuthRestoredSync } from '@/utils/auth';
import {
  attachAuthCookieToRequestConfig,
  buildLoginStatusVerifyConfig,
  createHttp301SessionGuard,
  redactSensitiveErrorForLog,
  SESSION_EXPIRED_TOAST_TEXT
} from '@/utils/authSession';
import { showFloatingToast } from '@/utils/shortcutToast';

import { isElectron, isMobile } from '.';
import { authorizeDesktopRequest, desktopMusicApi } from './desktopMusicApi';

// 扩展请求配置接口
interface CustomAxiosRequestConfig extends InternalAxiosRequestConfig {
  retryCount?: number;
  noRetry?: boolean;
  skip301Guard?: boolean;
  androidLocalLoopbackOnly?: boolean;
}

const STRICT_LOOPBACK_ORIGIN_REGEX = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const STRICT_LOCAL_AUTH_TOKEN_REGEX = /^[A-Za-z0-9._~+/=-]{16,256}$/;

export function isRelativeApiRoute(route = ''): boolean {
  return !/^(?:[a-z][a-z\d+.\-]*:|\/\/)|[\\\s\x00-\x1f]/i.test(route);
}

// The API clients accept only relative route names. Re-evaluate the native port
// on each dispatch, including retries after a local server restart.
export function isNativeLocalRequest(
  config: { baseURL?: string; url?: string },
  expectedLocalOrigin: string
): boolean {
  if (!config.baseURL || !STRICT_LOOPBACK_ORIGIN_REGEX.test(expectedLocalOrigin)) return false;
  const port = Number(expectedLocalOrigin.split(':').pop());
  if (port < 1 || port > 65535) return false;
  return config.baseURL.replace(/\/+$/, '') === expectedLocalOrigin &&
    isRelativeApiRoute(config.url);
}

function resolveStrictAndroidLocalLoopbackEndpoint(): { baseURL: string; localToken: string } | null {
  if (typeof window === 'undefined') return null;
  if (!isAndroid() || isIOSNativeEnv() || (window as any).electron) return null;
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

  let resolvedBase = '';
  let localServerUrl = '';
  let localToken = '';
  try {
    resolvedBase = resolveBaseURL();
    localServerUrl = getAndroidLocalServerUrl();
    localToken = getAndroidLocalAuthToken();
  } catch {
    return null;
  }

  const localMatch = STRICT_LOOPBACK_ORIGIN_REGEX.exec(localServerUrl);
  const resolvedMatch = STRICT_LOOPBACK_ORIGIN_REGEX.exec(resolvedBase);
  if (!localMatch || !resolvedMatch) return null;
  if (localMatch[1] !== String(port) || resolvedMatch[1] !== String(port)) return null;
  if (resolvedBase !== localServerUrl) return null;

  if (
    typeof localToken !== 'string' ||
    typeof cfg.localToken !== 'string' ||
    localToken !== cfg.localToken ||
    !STRICT_LOCAL_AUTH_TOKEN_REGEX.test(localToken)
  ) {
    return null;
  }

  return { baseURL: localServerUrl, localToken };
}

const DEFAULT_CLOUD_WEB_API = 'https://xiaopang-naiwa-music.netlify.app/api';

export const getDefaultWebApiBaseUrl = (): string => {
  if (typeof window !== 'undefined') {
    const host = window.location.hostname.toLowerCase();
    if (host.endsWith('.netlify.app')) {
      return '/api';
    }
  }
  const envApi = typeof import.meta.env.VITE_API === 'string' ? import.meta.env.VITE_API.trim() : '';
  if (envApi && envApi !== 'undefined') {
    return envApi.replace(/\/+$/, '');
  }
  return DEFAULT_CLOUD_WEB_API;
};

export function isValidCustomWebApiUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !/[\s\r\n\0]/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export const resolveBaseURL = () => {
  if (window.electron) {
    return desktopMusicApi?.baseURL || '';
  }
  if (isAndroid()) {
    return getAndroidApiBaseUrl();
  }
  const pwaApi = typeof localStorage !== 'undefined' ? localStorage.getItem('alger_pwa_api_url')?.trim() : '';
  if (pwaApi && isValidCustomWebApiUrl(pwaApi)) {
    return pwaApi.replace(/\/+$/, '');
  }
  return getDefaultWebApiBaseUrl();
};

const baseURL = resolveBaseURL();

const request = axios.create({
  baseURL,
  timeout: 15000,
  withCredentials: !isAndroid()
});

// 最大重试次数
const MAX_RETRIES = 1;
// 重试延迟（毫秒）
const RETRY_DELAY = 500;

const shouldUseCookieHeader = (urlBase: string | undefined): boolean => {
  if (isElectron) return true;
  if (isAndroid()) return true;
  const clean = String(urlBase || '')
    .trim()
    .replace(/\/+$/, '');
  // W6: 所有合法 HTTPS 或同源路径均通过请求头传递凭据，避免将 MUSIC_U 拼入 GET 查询参数
  return isValidCustomWebApiUrl(clean);
};

// 请求拦截器
request.interceptors.request.use(
  (config: CustomAxiosRequestConfig) => {
    if (config.androidLocalLoopbackOnly) {
      const trusted = resolveStrictAndroidLocalLoopbackEndpoint();
      if (!trusted || !isNativeLocalRequest({ baseURL: trusted.baseURL, url: config.url }, trusted.baseURL)) {
        const err: any = new Error('untrusted_endpoint');
        err.code = 'ERR_UNTRUSTED_LOOPBACK_ENDPOINT';
        return Promise.reject(err);
      }
      config.baseURL = trusted.baseURL;
      config.withCredentials = false;
      config.maxRedirects = 0;
      config.noRetry = true;
      config.headers = config.headers || ({} as any);
      (config.headers as any)['X-Alger-Token'] = trusted.localToken;
    } else {
      config.baseURL = resolveBaseURL();
      if (isElectron) authorizeDesktopRequest(config);
      // 访问本机内置回环代理时严格核对精确 origin + 端口后才携带每进程随机鉴权令牌，防止被构造前缀或同机其他端口截获
      if (isAndroid() && typeof config.baseURL === 'string') {
        const expectedLocalOrigin = getAndroidLocalServerUrl();
        if (isNativeLocalRequest(config, expectedLocalOrigin)) {
          const localToken = getAndroidLocalAuthToken();
          if (localToken) {
            config.headers = config.headers || ({} as any);
            (config.headers as any)['X-Alger-Token'] = localToken;
          }
        } else {
          if (config.headers) {
            for (const key of Object.keys(config.headers)) {
              if (key.toLowerCase() === 'x-alger-token') delete config.headers[key];
            }
          }
          if (!/^https:\/\//i.test(config.baseURL) || !isValidCustomWebApiUrl(config.baseURL) ||
              !isRelativeApiRoute(config.url)) {
            throw new Error('自定义接口必须使用 HTTPS 和相对请求路径');
          }
        }
      }
    }
    // 只在retryCount未定义时初始化为0
    if (config.retryCount === undefined) {
      config.retryCount = 0;
    }

    // 在请求发送之前做一些处理
    // 在get请求params中添加timestamp
    config.params = {
      ...config.params,
      timestamp: Date.now(),
      device: isElectron ? 'pc' : isMobile ? 'mobile' : 'web'
    };
    if (isAndroid() && typeof localStorage !== 'undefined' && !localStorage.getItem('token')) {
      ensureAndroidAuthRestoredSync();
    }
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
    attachAuthCookieToRequestConfig(config, token, {
      preferHeader: shouldUseCookieHeader(config.baseURL)
    });
    return config;
  },
  (error) => {
    // 当请求异常时做一些处理
    return Promise.reject(error);
  }
);

const NO_RETRY_URLS = ['暂时没有'];

const isClientOfflineNow = (): boolean => {
  try {
    if (useOfflineAvailabilityStore().isOffline) {
      return true;
    }
  } catch {
    // ignore if Pinia is not active yet
  }
  return typeof navigator !== 'undefined' && navigator.onLine === false;
};

const session301Guard = createHttp301SessionGuard({
  verifySession: () =>
    request.get('/login/status', buildLoginStatusVerifyConfig() as CustomAxiosRequestConfig),
  hasActiveAuthSession: () => {
    try {
      if (typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('token'))) {
        return true;
      }
    } catch {
      // ignore
    }
    try {
      const userStore = useUserStore();
      return Boolean(userStore.user?.userId && userStore.loginType !== 'uid');
    } catch {
      return false;
    }
  },
  isOffline: isClientOfflineNow,
  onConfirmedExpired: async () => {
    try {
      const userStore = useUserStore();
      await userStore.handleLogout();
    } catch {
      // ignore if Pinia is not active yet
    }
    showFloatingToast(SESSION_EXPIRED_TOAST_TEXT, 'ri-error-warning-line', 2600);
  }
});

// 响应拦截器
request.interceptors.response.use(
  (response) => {
    try {
      const reqUrl = String(response?.config?.url || '');
      const bodyCode = response?.data?.code;
      if (
        !reqUrl.includes('__alger_health') &&
        bodyCode !== 502 &&
        bodyCode !== 503 &&
        bodyCode !== 504
      ) {
        useOfflineAvailabilityStore().markOnline();
      }
    } catch {
      // ignore if Pinia is not active yet
    }
    return response;
  },
  async (error) => {
    if ((error as any)?.code === 'ERR_UNTRUSTED_LOOPBACK_ENDPOINT') {
      return Promise.reject(error);
    }
    console.error('[request] error:', redactSensitiveErrorForLog(error));
    const config = error.config as CustomAxiosRequestConfig;

    // 离线安静模式：断网时立即快速失败并打标，避免无意义重试与重复弹窗
    if (isClientOfflineNow()) {
      (error as any).isOfflineError = true;
      return Promise.reject(error);
    }

    // 如果没有配置，直接返回错误
    if (!config) {
      return Promise.reject(error);
    }

    // 处理 301 状态码：先加防重入锁调用 /login/status 核验，防止冷启动竞态或单次波动误登出
    if (
      error.response?.status === 301 &&
      config.skip301Guard !== true &&
      config.params?.noLogin !== true
    ) {
      const guardResult = await session301Guard.handle301({
        url: String(config.url || ''),
        noLogin: config.params?.noLogin === true,
        skip301Guard: config.skip301Guard
      });
      if (guardResult.action === 'logged-out') {
        console.warn(`[request] HTTP 301 确认会话失效 (${guardResult.reason})，已清理登录态`);
        config.noRetry = true;
      } else if (guardResult.action === 'kept-valid') {
        console.info(
          `[request] 收到 HTTP 301 但 /login/status 仍有效 (${guardResult.reason})，保留登录态并允许安全重试`
        );
      } else {
        console.info(`[request] HTTP 301 未触发登出 (${guardResult.reason})`);
        config.noRetry = true;
      }
    }

    // 桌面代理已返回明确的请求错误或限流时，不重复提交同一请求。
    const status = error.response?.status;
    if (isElectron && status >= 400 && status < 500 && status !== 408) {
      return Promise.reject(error);
    }

    // 检查是否还可以重试
    if (
      config.retryCount !== undefined &&
      config.retryCount < MAX_RETRIES &&
      !NO_RETRY_URLS.includes(config.url as string) &&
      !config.noRetry
    ) {
      config.retryCount++;
      console.error(`请求重试第 ${config.retryCount} 次`);

      // 延迟重试
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));

      // 重新发起请求
      return request(config);
    }

    console.error(`重试${MAX_RETRIES}次后仍然失败`);
    return Promise.reject(error);
  }
);

export default request;
