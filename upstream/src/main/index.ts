import { electronApp, optimizer } from '@electron-toolkit/utils';
import { app, dialog, ipcMain, nativeImage, protocol, session } from 'electron';
import { join } from 'path';

import type { Language } from '../i18n/main';
import i18n from '../i18n/main';
import { loadLyricWindow } from './lyric';
import { initializeCacheManager } from './modules/cache';
import { getStore, initializeConfig } from './modules/config';
import { buildDesktopCspHeader } from './modules/desktopCsp';
import { initializeFileManager } from './modules/fileManager';
import { initializeFonts } from './modules/fonts';
import {
  getTrustedLyricWindow,
  isTrustedAppFrame,
  isTrustedMainFrame
} from './modules/ipcTrust';
import { initializeLocalMusicScanner } from './modules/localMusicScanner';
import { initializeLoginWindow } from './modules/loginWindow';
import { initLxMusicHttp } from './modules/lxMusicHttp';
import { initializeOtherApi } from './modules/otherApi';
import { initializeRemoteControl } from './modules/remoteControl';
import { initializeSecureSecretStore } from './modules/secureSecretStore';
import { initializeShortcuts } from './modules/shortcuts';
import { initializeTray, updateCurrentSong, updatePlayState, updateTrayMenu } from './modules/tray';
import { setupUpdateHandlers } from './modules/update';
import { createMainWindow, initializeWindowManager, setAppQuitting } from './modules/window';
import { initWindowSizeManager } from './modules/window-size';
import { startMusicApi } from './server';

// 导入所有图标
const iconPath = join(__dirname, '../../resources');
const icon = nativeImage.createFromPath(
  process.platform === 'darwin' ? join(iconPath, 'icon.icns') : join(iconPath, 'icon.png')
);

let mainWindow: Electron.BrowserWindow;

protocol.registerSchemesAsPrivileged([
  { scheme: 'local', privileges: { secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }
]);

function configureDesktopSession() {
  const currentSession = session.defaultSession;
  const isPlayer = (contents: Electron.WebContents | null) =>
    Boolean(mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents);
  const permitted = new Set(['fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);

  currentSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
    if (!isPlayer(contents) || !details.isMainFrame) return false;
    return permitted.has(permission) || (permission === 'media' && details.mediaType === 'audio');
  });
  currentSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!isPlayer(contents) || !details.isMainFrame) return callback(false);
    if (permission === 'media' && 'mediaTypes' in details) {
      const types = details.mediaTypes ?? [];
      if (types.length === 1 && types[0] === 'video') {
        void dialog.showMessageBox(mainWindow, {
          type: 'question',
          message: '允许小庞奶娃音乐使用摄像头扫描同步二维码吗？',
          buttons: ['允许', '取消'],
          cancelId: 1,
          defaultId: 1
        }).then(({ response }) => callback(response === 0), () => callback(false));
        return;
      }
    }
    callback(permitted.has(permission));
  });

  // Chromium requires a CORS-readable stream when connecting HTML audio to the EQ.
  // Only the player's media requests to music CDNs can receive this header.
  const hosts = ['music.126.net', 'music.163.com', 'music.126.com', 'qq.com', 'kuwo.cn',
    'kugou.com', 'migu.cn', 'miguvideo.com', 'bilivideo.com', 'bilivideo.cn', 'joox.com'];
  const devOrigin = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : undefined;
  const desktopCsp = buildDesktopCspHeader({ devOrigin });
  const isAppWindow = (contents: Electron.WebContents | null) => {
    if (isPlayer(contents)) return true;
    const lyricWin = getTrustedLyricWindow();
    return Boolean(lyricWin && !lyricWin.isDestroyed() && contents === lyricWin.webContents);
  };

  currentSession.webRequest.onHeadersReceived((details, callback) => {
    const contents = details.webContents ?? null;
    if (details.resourceType === 'mainFrame' && isAppWindow(contents)) {
      const headers = { ...details.responseHeaders };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-security-policy') delete headers[key];
      }
      headers['Content-Security-Policy'] = [desktopCsp];
      return callback({ responseHeaders: headers });
    }
    if (details.resourceType === 'media' && isPlayer(contents)) {
      try {
        const mediaHost = new URL(details.url).hostname.toLowerCase();
        if (hosts.some((host) => mediaHost === host || mediaHost.endsWith(`.${host}`))) {
          const headers = { ...details.responseHeaders };
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'access-control-allow-origin') delete headers[key];
          }
          headers['Access-Control-Allow-Origin'] = ['*'];
          return callback({ responseHeaders: headers });
        }
      } catch {
        // ignore invalid media URL
      }
    }
    callback({});
  });
}

// 初始化应用
async function initialize() {
  const store = getStore();

  // 设置初始语言
  const savedLanguage = store.get('set.language') as Language;
  if (savedLanguage) {
    i18n.global.locale = savedLanguage;
  }

  // 初始化文件管理
  initializeFileManager();
  // 初始化歌词缓存管理
  initializeCacheManager();
  // 初始化其他 API （搜索建议等）
  initializeOtherApi();
  // 初始化窗口管理
  initializeWindowManager();
  // 初始化字体管理
  initializeFonts();
  // 初始化登录窗口
  initializeLoginWindow();
  // 初始化本地音乐扫描模块
  initializeLocalMusicScanner();
  // 初始化系统安全凭据存储（早于创建主窗口注册 IPC，避免渲染进程启动读取同步口令时漏接）
  initializeSecureSecretStore(() => mainWindow || null);

  // The renderer reads the selected port at startup. Wait for the loopback API to bind.
  try {
    await startMusicApi();
  } catch (error) {
    console.error('本机音乐服务启动失败，可继续播放本地文件', error);
    void dialog.showMessageBox({
      type: 'warning',
      message: '本机音乐服务启动失败，在线搜索暂时不可用。仍可使用本地音乐。',
      buttons: ['知道了']
    });
  }

  mainWindow = createMainWindow(icon);

  // 初始化托盘
  initializeTray(iconPath, mainWindow);

  // 初始化落雪音乐 HTTP 请求处理
  initLxMusicHttp();

  // 加载歌词窗口
  loadLyricWindow(ipcMain, mainWindow);

  // 初始化快捷键
  initializeShortcuts(mainWindow);

  // 初始化远程控制服务
  initializeRemoteControl(mainWindow);

  // 初始化更新处理程序
  setupUpdateHandlers(mainWindow);
}

// 检查是否为第一个实例
const isSingleInstance = app.requestSingleInstanceLock();

if (!isSingleInstance) {
  app.quit();
} else {
  // 在应用准备就绪前初始化GPU加速设置
  // 必须在 app.ready 之前调用 disableHardwareAcceleration
  try {
    // 初始化配置管理以获取GPU加速设置
    const store = initializeConfig();
    const enableGpuAcceleration = store.get('set.enableGpuAcceleration', true) as boolean;

    if (!enableGpuAcceleration) {
      console.log('GPU加速已禁用');
      app.disableHardwareAcceleration();
    } else {
      console.log('GPU加速已启用');
    }
  } catch (error) {
    console.error('GPU加速设置初始化失败:', error);
    // 如果配置读取失败，默认启用GPU加速
  }
  // 当第二个实例启动时，将焦点转移到第一个实例的窗口
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // 应用程序准备就绪时的处理
  app.whenReady().then(async () => {
    // 设置应用ID
    electronApp.setAppUserModelId('com.xiaopang.naiwamusic');

    // 监听窗口创建事件
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window);
    });

    // 初始化窗口大小管理器
    initWindowSizeManager();

    configureDesktopSession();
    await initialize();
  }).catch((error) => {
    console.error('桌面应用初始化失败', error);
    dialog.showErrorBox('小庞奶娃音乐启动失败', error instanceof Error ? error.message : String(error));
    app.quit();
  });

  // 监听语言切换
  ipcMain.on('change-language', (event, locale: Language) => {
    if (!isTrustedMainFrame(event)) return;
    // 更新主进程的语言设置
    i18n.global.locale = locale;
    // 更新托盘菜单
    updateTrayMenu(mainWindow);
    // 通知所有窗口语言已更改
    mainWindow?.webContents.send('language-changed', locale);
  });

  // 监听播放状态变化
  ipcMain.on('update-play-state', (event, playing: boolean) => {
    if (!isTrustedMainFrame(event)) return;
    updatePlayState(Boolean(playing));
  });

  // 监听当前歌曲变化
  ipcMain.on('update-current-song', (event, song: any) => {
    if (!isTrustedMainFrame(event)) return;
    updateCurrentSong(song);
  });

  // 所有窗口关闭时的处理
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  // 应用即将退出时的处理
  app.on('before-quit', () => {
    // 设置退出标志
    setAppQuitting(true);
  });

  // 重启应用
  ipcMain.on('restart', (event) => {
    if (!isTrustedMainFrame(event)) return;
    app.relaunch();
    app.exit(0);
  });

  // 获取系统架构信息
  ipcMain.on('get-arch', (event) => {
    event.returnValue = isTrustedAppFrame(event) ? process.arch : '';
  });
}
