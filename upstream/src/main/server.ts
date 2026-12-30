import { app, ipcMain } from 'electron';
import { isIP } from 'node:net';

import { listenForMusicRequests } from './desktopMusicServer';
import { getStore } from './modules/config';
import { isTrustedMainFrame } from './modules/ipcTrust';
import { type Platform, unblockMusic } from './unblockMusic';

ipcMain.handle('unblock-music', async (event, id, songData, enabledSources) => {
  if (!isTrustedMainFrame(event)) {
    return { error: '未授权的 IPC 调用来源' };
  }
  try {
    return await unblockMusic(id, songData, 1, enabledSources as Platform[]);
  } catch (error) {
    return { error: (error as Error).message || '未知错误' };
  }
});

let musicApi: { baseURL: string; token: string } | undefined;

export function getDesktopMusicApi() {
  if (!musicApi) throw new Error('本地音乐服务未启动');
  return musicApi;
}

const devOrigin =
  !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : undefined;

ipcMain.on('desktop-music-api', (event) => {
  // E7: 严格校验主窗口主框架且匹配本应用 renderer/index.html（禁止放行任意 file://）
  event.returnValue = isTrustedMainFrame(event) ? musicApi || null : null;
});

function readNetworkSettings() {
  const { proxyConfig, enableRealIP, realIP } = getStore().get('set');
  const { protocol, host, port, enable } = proxyConfig || {};
  const proxy =
    enable && ['http', 'https'].includes(protocol) && host && port
      ? `${protocol}://${host}:${port}`
      : undefined;
  return { proxy, realIP: enableRealIP && isIP(realIP) ? realIP : undefined };
}

export async function startMusicApi() {
  if (musicApi) return;
  const port = Number(getStore().get('set.musicApiPort'));
  const { baseURL, token, server } = await listenForMusicRequests(
    port,
    readNetworkSettings,
    devOrigin
  );
  musicApi = { baseURL, token };
  app.once('will-quit', () => server.close());
}
