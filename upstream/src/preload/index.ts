import { contextBridge, ipcRenderer } from 'electron';

import type { AppUpdateState } from '../shared/appUpdate';
import { createRestrictedIpcRenderer } from '../shared/ipcChannels';

const restrictedIpc = createRestrictedIpcRenderer(ipcRenderer);

// Custom APIs for renderer
const api = Object.freeze({
  minimize: () => restrictedIpc.send('minimize-window'),
  maximize: () => restrictedIpc.send('maximize-window'),
  close: () => restrictedIpc.send('close-window'),
  quitApp: () => restrictedIpc.send('quit-app'),
  dragStart: (data: any) => restrictedIpc.send('drag-start', data),
  miniTray: () => restrictedIpc.send('mini-tray'),
  miniWindow: () => restrictedIpc.send('mini-window'),
  restore: () => restrictedIpc.send('restore-window'),
  restart: () => restrictedIpc.send('restart'),
  resizeWindow: (width: number, height: number) => restrictedIpc.send('resize-window', width, height),
  resizeMiniWindow: (showPlaylist: boolean) => restrictedIpc.send('resize-mini-window', showPlaylist),
  openLyric: () => restrictedIpc.send('open-lyric'),
  sendLyric: (data: any) => restrictedIpc.send('send-lyric', data),
  sendSong: (data: any) => restrictedIpc.send('update-current-song', data),
  unblockMusic: (id: number, data: any, enabledSources?: string[]) =>
    restrictedIpc.invoke('unblock-music', id, data, enabledSources),
  importCustomApiPlugin: () => restrictedIpc.invoke('import-custom-api-plugin'),
  importLxMusicScript: () => restrictedIpc.invoke('import-lx-music-script'),
  onLyricWindowClosed: (callback: () => void) => {
    restrictedIpc.on('lyric-window-closed', () => callback());
  },
  onLyricWindowReady: (callback: () => void) => {
    restrictedIpc.on('lyric-window-ready', () => callback());
  },
  getAppUpdateState: () => restrictedIpc.invoke('app-update:get-state') as Promise<AppUpdateState>,
  checkAppUpdate: (manual = false) =>
    restrictedIpc.invoke('app-update:check', { manual }) as Promise<AppUpdateState>,
  downloadAppUpdate: () => restrictedIpc.invoke('app-update:download') as Promise<AppUpdateState>,
  installAppUpdate: () => restrictedIpc.invoke('app-update:quit-and-install') as Promise<boolean>,
  openAppUpdatePage: () => restrictedIpc.invoke('app-update:open-release-page') as Promise<boolean>,
  onAppUpdateState: (callback: (state: AppUpdateState) => void) => {
    restrictedIpc.on('app-update:state', (_event, state: AppUpdateState) => callback(state));
  },
  removeAppUpdateListeners: () => {
    restrictedIpc.removeAllListeners('app-update:state');
  },
  onLanguageChanged: (callback: (locale: string) => void) => {
    restrictedIpc.on('language-changed', (_event, locale: string) => {
      callback(locale);
    });
  },
  invoke: (channel: string, ...args: any[]) => {
    const validChannels = [
      'get-lyrics',
      'clear-lyrics-cache',
      'get-system-fonts',
      'get-cached-lyric',
      'cache-lyric',
      'clear-lyric-cache',
      'scan-local-music',
      'scan-local-music-with-stats',
      'parse-local-music-metadata'
    ];
    if (validChannels.includes(channel)) {
      return restrictedIpc.invoke(channel, ...args);
    }
    return Promise.reject(new Error(`未授权的 IPC 通道: ${channel}`));
  },
  getSearchSuggestions: (keyword: string) => restrictedIpc.invoke('get-search-suggestions', keyword),
  lxMusicHttpRequest: (request: { url: string; options: any; requestId: string }) =>
    restrictedIpc.invoke('lx-music-http-request', request),
  lxMusicHttpCancel: (requestId: string) => restrictedIpc.invoke('lx-music-http-cancel', requestId),
  scanLocalMusic: (folderPath: string) => restrictedIpc.invoke('scan-local-music', folderPath),
  scanLocalMusicWithStats: (folderPath: string) =>
    restrictedIpc.invoke('scan-local-music-with-stats', folderPath),
  parseLocalMusicMetadata: (filePaths: string[]) =>
    restrictedIpc.invoke('parse-local-music-metadata', filePaths),
  isSecureStorageAvailable: () => Boolean(restrictedIpc.sendSync('secure-secret:is-available')),
  secureGetSecretSync: (key: string) =>
    String(restrictedIpc.sendSync('secure-secret:get-sync', key) || ''),
  secureSetSecretSync: (key: string, value: string) =>
    Boolean(restrictedIpc.sendSync('secure-secret:set-sync', key, value)),
  secureRemoveSecretSync: (key: string) =>
    Boolean(restrictedIpc.sendSync('secure-secret:remove-sync', key)),
  secureGetSecret: (key: string) => restrictedIpc.invoke('secure-secret:get', key) as Promise<string>,
  secureSetSecret: (key: string, value: string) =>
    restrictedIpc.invoke('secure-secret:set', key, value) as Promise<boolean>,
  secureRemoveSecret: (key: string) =>
    restrictedIpc.invoke('secure-secret:remove', key) as Promise<boolean>
});

// 仅暴露经通道白名单受限的 ipcRenderer，彻底移除原始 electronAPI / webFrame / window.ipcRenderer
const safeElectron = Object.freeze({
  ipcRenderer: restrictedIpc,
  process: Object.freeze({
    platform: process.platform
  })
});

function isTrustedRenderer(): boolean {
  if (!process.isMainFrame) return false;
  try {
    const page = new URL(location.href);
    if (page.protocol === 'file:') {
      return /\/renderer\/index\.html$/i.test(page.pathname);
    }
    if (
      page.protocol === 'http:' &&
      (page.hostname === '127.0.0.1' || page.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

if (process.contextIsolated && isTrustedRenderer()) {
  try {
    contextBridge.exposeInMainWorld('electron', safeElectron);
    contextBridge.exposeInMainWorld('api', api);
  } catch (error) {
    console.error(error);
  }
}
