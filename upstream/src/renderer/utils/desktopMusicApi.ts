import type { InternalAxiosRequestConfig } from 'axios';

// The running port may differ from the preferred port when another process owns it.
export const desktopMusicApi: { baseURL: string; token: string } | null =
  window.electron?.ipcRenderer?.sendSync('desktop-music-api') ?? null;

export function authorizeDesktopRequest(config: InternalAxiosRequestConfig) {
  if (!desktopMusicApi || new URL(config.url || '/', desktopMusicApi.baseURL).origin !== desktopMusicApi.baseURL) {
    throw new Error('本地音乐服务不可用');
  }
  config.baseURL = desktopMusicApi.baseURL;
  config.headers.set('X-Alger-Token', desktopMusicApi.token);
  config.withCredentials = false;
}
