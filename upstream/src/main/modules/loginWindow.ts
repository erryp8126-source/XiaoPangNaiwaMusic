import { BrowserWindow, ipcMain, session } from 'electron';

import i18n from '../../i18n/main';
import { isTrustedMainFrame } from './ipcTrust';

let loginWindow: BrowserWindow | null = null;

const loginUrl = 'https://music.163.com/#/login/';
const loginTitle = i18n.global.t('login.qrTitle');

const ALLOWED_LOGIN_HOST_SUFFIXES = ['163.com', '126.net', 'netease.com', '127.net'];

export function isAllowedNeteaseLoginUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_LOGIN_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

/**
 * 打开登录窗口获取Cookie
 */
const openLoginWindow = async (mainWin: BrowserWindow) => {
  let loginTimer: NodeJS.Timeout | undefined;

  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return;
  }

  const loginSession = session.fromPartition('persist:login');
  const clearLoginPartition = () =>
    loginSession
      .clearStorageData({ storages: ['cookies', 'localstorage'] })
      .catch(() => {});

  // 启动前清理上次残留凭据
  await clearLoginPartition();

  loginWindow = new BrowserWindow({
    parent: mainWin,
    title: loginTitle,
    width: 1280,
    height: 800,
    center: true,
    autoHideMenuBar: true,
    webPreferences: {
      session: loginSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  });

  const win = loginWindow;
  win.on('closed', () => {
    if (loginTimer) clearInterval(loginTimer);
    if (loginWindow === win) loginWindow = null;
    // 关闭后立即清理 persist:login 分区，避免 Cookie 残留磁盘
    void clearLoginPartition();
  });

  // 阻止新窗口创建与跳出受信任网易云登录域名
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNeteaseLoginUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  const checkLogin = async () => {
    try {
      if (win.isDestroyed() || mainWin.isDestroyed()) {
        if (loginTimer) clearInterval(loginTimer);
        return;
      }

      const MUSIC_U = await loginSession.cookies.get({
        url: 'https://music.163.com/',
        name: 'MUSIC_U'
      });

      if (MUSIC_U.length && !win.isDestroyed() && !mainWin.isDestroyed()) {
        if (loginTimer) clearInterval(loginTimer);
        const value = `MUSIC_U=${MUSIC_U[0].value};`;

        mainWin.webContents.send('send-cookies', value);
        await clearLoginPartition();
        win.destroy();
      }
    } catch (error) {
      console.error('检查登录状态失败:', error);
    }
  };

  win.webContents.once('did-finish-load', () => {
    win.show();
    loginTimer = setInterval(checkLogin, 500);
  });
  void win.loadURL(loginUrl).catch((error) => {
    console.error('无法加载网易云登录页:', error);
    if (!win.isDestroyed()) win.close();
  });
};

export function initializeLoginWindow() {
  ipcMain.on('open-login', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const mainWin = BrowserWindow.fromWebContents(event.sender);
    if (mainWin) {
      void openLoginWindow(mainWin);
    }
  });
}

export default openLoginWindow;
