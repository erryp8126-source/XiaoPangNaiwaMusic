import axios from 'axios';

import { getAndroidLocalAuthToken, getAndroidLocalServerUrl, getAndroidMusicApiBaseUrl, isAndroid } from '@/utils/androidBridge';
import { authorizeDesktopRequest, desktopMusicApi } from '@/utils/desktopMusicApi';
import { getDefaultWebApiBaseUrl, isNativeLocalRequest, isRelativeApiRoute, isValidCustomWebApiUrl } from '@/utils/request';

const resolveMusicBaseUrl = () => {
  if (window.electron) return desktopMusicApi?.baseURL || '';
  if (isAndroid()) {
    return getAndroidMusicApiBaseUrl();
  }
  const pwaMusicApi =
    typeof localStorage !== 'undefined' ? localStorage.getItem('alger_pwa_music_api_url')?.trim() : '';
  if (pwaMusicApi && isValidCustomWebApiUrl(pwaMusicApi)) {
    return pwaMusicApi.replace(/\/+$/, '');
  }
  const envMusicApi =
    typeof import.meta.env.VITE_API_MUSIC === 'string' ? import.meta.env.VITE_API_MUSIC.trim() : '';
  if (envMusicApi && envMusicApi !== 'undefined' && envMusicApi !== '***') {
    return envMusicApi.replace(/\/+$/, '');
  }
  return getDefaultWebApiBaseUrl();
};

const baseURL = resolveMusicBaseUrl();
const request = axios.create({
  baseURL,
  timeout: 15000
});

// 请求拦截器
request.interceptors.request.use(
  (config) => {
    config.baseURL = resolveMusicBaseUrl();
    if (window.electron) authorizeDesktopRequest(config);
    if (isAndroid() && !window.electron) {
      config.headers.delete('X-Alger-Token');
      if (!isNativeLocalRequest(config, getAndroidLocalServerUrl())) {
        if (!isRelativeApiRoute(config.url) || !/^https:\/\//i.test(config.baseURL) ||
            !isValidCustomWebApiUrl(config.baseURL)) throw new Error('音乐接口地址无效，请检查 HTTPS 设置');
        return config;
      }
      const localToken = getAndroidLocalAuthToken();
      if (localToken) {
        config.headers = config.headers || ({} as any);
        (config.headers as any)['X-Alger-Token'] = localToken;
      }
    }
    return config;
  },
  (error) => {
    // 当请求异常时做一些处理
    return Promise.reject(error);
  }
);

export default request;
