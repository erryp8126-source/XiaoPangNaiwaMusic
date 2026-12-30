import { app, ipcMain } from 'electron';
import Store from 'electron-store';
import * as path from 'path';

import { createDefaultShortcuts, type ShortcutsConfig } from '../../shared/shortcuts';
import set from '../set.json';
import { isAllowedStoreReadKey, sanitizeStoreWrite } from './filePathSafety';
import { isTrustedAppFrame, isTrustedMainFrame } from './ipcTrust';
import { saveOptionalPreference } from './startupPreferences';

type SetConfig = {
  isProxy: boolean;
  proxyConfig: {
    enable: boolean;
    protocol: string;
    host: string;
    port: number;
  };
  enableRealIP: boolean;
  realIP: string;
  noAnimate: boolean;
  animationSpeed: number;
  author: string;
  authorUrl: string;
  musicApiPort: number;
  closeAction: 'ask' | 'minimize' | 'close';
  musicQuality: string;
  fontFamily: string;
  fontScope: 'global' | 'lyric';
  language: string;
  showTopAction: boolean;
  enableGpuAcceleration: boolean;
  downloadPath: string;
  enableDiskCache: boolean;
  diskCacheDir: string;
  diskCacheMaxSizeMB: number;
  diskCacheCleanupPolicy: 'lru' | 'fifo';
};
interface StoreType {
  set: SetConfig;
  shortcuts: ShortcutsConfig;
}

let store: Store<StoreType>;

/**
 * 初始化配置管理
 */
export function initializeConfig() {
  // GPU 配置在 ready 前读取，后续初始化复用同一实例和 IPC 监听器。
  if (store) return store;

  // Avoid an unguarded write of defaults inside the electron-store constructor.
  store = new Store<StoreType>({ name: 'config' });
  saveOptionalPreference(() => {
    const current = store.store;
    const settings = { ...(current.set ?? (set as SetConfig)) };
    settings.downloadPath ||= app.getPath('downloads');
    settings.diskCacheDir ||= path.join(app.getPath('userData'), 'cache');
    settings.diskCacheMaxSizeMB ??= 4096;
    settings.diskCacheCleanupPolicy ||= 'lru';
    settings.enableDiskCache ??= true;
    const patch: Partial<StoreType> = {};
    if (JSON.stringify(settings) !== JSON.stringify(current.set)) patch.set = settings;
    if (!current.shortcuts) patch.shortcuts = createDefaultShortcuts();
    if (Object.keys(patch).length) store.set(patch);
  });

  // 定义受控 ipcRenderer 监听事件（E1：严格校验发送方与键白名单/Schema，禁止篡改 downloadedSongs/remoteControl）
  ipcMain.on('set-store-value', (event, key, value) => {
    if (!isTrustedMainFrame(event)) return;
    const existingSet = store.get('set') as unknown as Record<string, unknown> | undefined;
    const checked = sanitizeStoreWrite(key, value, existingSet);
    if (!checked.ok) {
      console.warn('[Config] 拒绝未授权或非法配置写入:', checked.reason);
      return;
    }
    store.set(checked.key as any, checked.value as any);
  });

  ipcMain.on('get-store-value', (event, key) => {
    const trusted = key === 'set' ? isTrustedAppFrame(event) : isTrustedMainFrame(event);
    if (!trusted || !isAllowedStoreReadKey(key)) {
      event.returnValue = '';
      return;
    }
    event.returnValue = store.get(key as any) ?? '';
  });

  ipcMain.handle('get-store-value', (event, key) => {
    const trusted = key === 'set' ? isTrustedAppFrame(event) : isTrustedMainFrame(event);
    if (!trusted || !isAllowedStoreReadKey(key)) {
      return undefined;
    }
    return store.get(key as any);
  });

  // GPU加速设置更新处理
  // 注意：GPU加速设置必须在应用启动时在app.ready之前设置才能生效
  ipcMain.on('update-gpu-acceleration', (event, enabled: boolean) => {
    if (!isTrustedMainFrame(event) || typeof enabled !== 'boolean') return;
    try {
      console.log('GPU加速设置更新:', enabled);
      store.set('set.enableGpuAcceleration', enabled);

      // GPU加速设置需要重启应用才能生效
      event.sender.send('gpu-acceleration-updated', enabled);
      console.log('GPU加速设置已保存，重启应用后生效');
    } catch (error) {
      console.error('GPU加速设置更新失败:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      event.sender.send('gpu-acceleration-update-error', errorMessage);
    }
  });

  return store;
}

export function getStore() {
  return store;
}
