import { app as electronApp, ipcMain } from 'electron';
import type { Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { getStore } from './config';
import { isTrustedMainFrame } from './ipcTrust';
import {
  createRemoteControlApp,
  defaultRemoteControlConfig,
  normalizeRemoteControlConfig,
  type RemoteControlConfig,
  startRemoteControlServer
} from './remoteControlApp';
import { saveOptionalPreference } from './startupPreferences';

export type { RemoteControlConfig };
export { defaultRemoteControlConfig };

let server: Server | null = null;
let boundPort: number = defaultRemoteControlConfig.port;
let mainWindowRef: Electron.BrowserWindow | null = null;
let currentSong: unknown = null;
let isPlaying = false;
let quitHookRegistered = false;

function getLocalIpAddresses(): string[] {
  const interfaces = os.networkInterfaces();
  const addresses: string[] = [];

  for (const key in interfaces) {
    const iface = interfaces[key];
    if (iface) {
      for (const alias of iface) {
        if (alias.family === 'IPv4' && !alias.internal) {
          addresses.push(alias.address);
        }
      }
    }
  }

  return addresses;
}

function getRemoteHtmlPath(): string {
  const resourcesPath = process.resourcesPath || '';
  const isDev = process.env.NODE_ENV === 'development';
  const htmlPath = path.join(process.cwd(), 'resources', 'html', 'remote-control.html');
  return isDev ? htmlPath : path.join(resourcesPath, 'html', 'remote-control.html');
}

export function initializeRemoteControl(mainWindow: Electron.BrowserWindow) {
  mainWindowRef = mainWindow;
  const store = getStore() as any;
  const existing = store.get('remoteControl') as Partial<RemoteControlConfig> | undefined;
  const config = normalizeRemoteControlConfig(existing, existing);

  if (!existing || existing.token !== config.token || existing.allowLan === undefined) {
    saveOptionalPreference(() => {
      store.set('remoteControl', config);
    });
  }

  if (!quitHookRegistered) {
    quitHookRegistered = true;
    electronApp.once('will-quit', () => {
      stopServer();
    });
  }

  ipcMain.on('update-current-song', (event, song: unknown) => {
    if (!isTrustedMainFrame(event)) return;
    currentSong = song;
  });

  ipcMain.on('update-play-state', (event, playing: boolean) => {
    if (!isTrustedMainFrame(event)) return;
    isPlaying = Boolean(playing);
  });

  ipcMain.on('update-remote-control-config', (event, rawConfig: unknown) => {
    if (!isTrustedMainFrame(event)) return;
    if (server) {
      stopServer();
    }

    const prev = store.get('remoteControl') as Partial<RemoteControlConfig> | undefined;
    const sanitized = normalizeRemoteControlConfig(rawConfig, prev);
    store.set('remoteControl', sanitized);

    if (sanitized.enabled) {
      startServer(sanitized);
    }
  });

  ipcMain.handle('get-remote-control-config', (event) => {
    if (!isTrustedMainFrame(event)) return null;
    const stored = store.get('remoteControl') as Partial<RemoteControlConfig> | undefined;
    const normalized = normalizeRemoteControlConfig(stored, stored);
    if (!stored || stored.token !== normalized.token) {
      saveOptionalPreference(() => {
        store.set('remoteControl', normalized);
      });
    }
    return normalized;
  });

  ipcMain.handle('get-local-ip-addresses', (event) => {
    if (!isTrustedMainFrame(event)) return [];
    return getLocalIpAddresses();
  });

  if (config.enabled) {
    startServer(config);
  }
}

function startServer(config: RemoteControlConfig) {
  if (!mainWindowRef || mainWindowRef.isDestroyed()) {
    console.error('主窗口未初始化，无法启动远程控制服务');
    return;
  }

  boundPort = config.port;
  const expressApp = createRemoteControlApp({
    config,
    getPort: () => boundPort,
    getLocalIps: () => getLocalIpAddresses(),
    getIsPlaying: () => isPlaying,
    getCurrentSong: () => currentSong,
    getHtmlFilePath: () => getRemoteHtmlPath(),
    onCommand: (shortcut) => {
      if (!mainWindowRef || mainWindowRef.isDestroyed()) return false;
      mainWindowRef.webContents.send('global-shortcut', shortcut);
      return true;
    }
  });

  try {
    server = startRemoteControlServer(expressApp, config, {
      onListening: (host, actualPort) => {
        boundPort = actualPort;
        console.log(`远程控制服务已启动，监听地址: ${host}:${actualPort}`);
      },
      onError: (error) => {
        console.error('远程控制服务运行错误:', error.message);
        stopServer();
      }
    });
  } catch (error) {
    console.error('启动远程控制服务失败:', error);
    stopServer();
  }
}

export function stopServer() {
  if (server) {
    const closing = server;
    server = null;
    try {
      closing.close();
    } catch {
      // ignore close errors
    }
    console.log('远程控制服务已停止');
  }
}
