import { is } from '@electron-toolkit/utils';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  session,
  shell
} from 'electron';
import Store from 'electron-store';
import { join } from 'path';

import i18n from '../../i18n/main';
import { isTrustedMainFrame, registerTrustedMainWindow } from './ipcTrust';
import {
  applyContentZoom,
  applyInitialState,
  calculateMinimumWindowSize,
  DEFAULT_MAIN_HEIGHT,
  DEFAULT_MAIN_WIDTH,
  DEFAULT_MINI_HEIGHT,
  DEFAULT_MINI_WIDTH,
  getWindowOptions,
  getWindowState,
  initWindowSizeHandlers,
  inMiniMode,
  saveWindowState,
  setMiniMode,
  WindowState
} from './window-size';

const store = new Store();

// 保存主窗口引用，以便在 activate 事件中使用
let mainWindowInstance: BrowserWindow | null = null;
let isPlaying = false;
let isAppQuitting = false;
// 保存迷你模式前的窗口状态
let preMiniModeState: WindowState = {
  width: DEFAULT_MAIN_WIDTH,
  height: DEFAULT_MAIN_HEIGHT,
  x: undefined,
  y: undefined,
  isMaximized: false
};

/**
 * 设置应用退出状态
 */
export function setAppQuitting(quitting: boolean) {
  isAppQuitting = quitting;
}

/**
 * 初始化代理设置
 */
function initializeProxy() {
  const defaultConfig = {
    enable: false,
    protocol: 'http',
    host: '127.0.0.1',
    port: 7890
  };

  const proxyConfig = store.get('set.proxyConfig', defaultConfig) as {
    enable: boolean;
    protocol: string;
    host: string;
    port: number;
  };

  if (proxyConfig?.enable) {
    const proxyRules = `${proxyConfig.protocol}://${proxyConfig.host}:${proxyConfig.port}`;
    session.defaultSession.setProxy({ proxyRules });
  } else {
    session.defaultSession.setProxy({ proxyRules: '' });
  }
}

function setThumbarButtons(window: BrowserWindow) {
  if (process.platform !== 'win32' || window.isDestroyed()) return;
  window.setThumbarButtons([
    {
      tooltip: i18n.global.t('common.tray.prev'),
      icon: nativeImage.createFromPath(join(app.getAppPath(), 'resources/icons', 'prev.png')),
      click() {
        window.webContents.send('global-shortcut', 'prevPlay');
      }
    },

    {
      tooltip: i18n.global.t(isPlaying ? 'common.tray.pause' : 'common.tray.play'),
      icon: nativeImage.createFromPath(
        join(app.getAppPath(), 'resources/icons', isPlaying ? 'pause.png' : 'play.png')
      ),
      click() {
        window.webContents.send('global-shortcut', 'togglePlay');
      }
    },

    {
      tooltip: i18n.global.t('common.tray.next'),
      icon: nativeImage.createFromPath(join(app.getAppPath(), 'resources/icons', 'next.png')),
      click() {
        window.webContents.send('global-shortcut', 'nextPlay');
      }
    }
  ]);
}

/**
 * 初始化窗口管理相关的IPC监听
 */
export function initializeWindowManager() {
  // 初始化代理设置
  initializeProxy();

  ipcMain.on('minimize-window', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.minimize();
    }
  });

  ipcMain.on('maximize-window', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
      // 状态保存在事件监听器中处理
    }
  });

  ipcMain.on('close-window', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      // 在 macOS 上，关闭窗口不应该退出应用，而是隐藏窗口
      if (process.platform === 'darwin') {
        win.hide();
      } else {
        app.quit();
      }
    }
  });

  // 强制退出应用（用于免责声明拒绝等场景）
  ipcMain.on('quit-app', (event) => {
    if (!isTrustedMainFrame(event)) return;
    setAppQuitting(true);
    app.quit();
  });

  ipcMain.on('mini-tray', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.hide();
    }
  });

  ipcMain.on('mini-window', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === mainWindowInstance && !inMiniMode) {
      // 保存当前窗口状态，以便之后恢复
      preMiniModeState = saveWindowState(win);
      setMiniMode(true);
      console.log('保存正常模式状态用于恢复:', JSON.stringify(preMiniModeState));

      // 获取屏幕工作区尺寸
      const display = screen.getDisplayMatching(win.getBounds());
      const { width: screenWidth, x: screenX } = display.workArea;

      // 设置迷你窗口的大小和位置
      win.unmaximize();
      win.setMinimumSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT);
      win.setMaximumSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT);
      win.setSize(DEFAULT_MINI_WIDTH, DEFAULT_MINI_HEIGHT, false); // 禁用动画
      // 将迷你窗口放在工作区的右上角，留出一些边距
      win.setPosition(
        screenX + screenWidth - DEFAULT_MINI_WIDTH - 20,
        display.workArea.y + 20,
        false
      );
      win.setAlwaysOnTop(true);
      win.setSkipTaskbar(false);
      win.setResizable(false);

      // 发送事件到渲染进程，通知切换到迷你模式
      win.webContents.send('mini-mode', true);

      // 迷你窗口使用默认的缩放比
      win.webContents.setZoomFactor(1);
    }
  });

  // 恢复窗口
  ipcMain.on('restore-window', (event) => {
    if (!isTrustedMainFrame(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === mainWindowInstance && inMiniMode) {
      // 恢复窗口的大小调整功能
      win.setResizable(true);
      win.setMaximumSize(0, 0); // 取消最大尺寸限制

      console.log('从迷你模式恢复，使用保存的状态:', JSON.stringify(preMiniModeState));

      // 设置适当的最小尺寸
      const { minWidth, minHeight } = calculateMinimumWindowSize();
      win.setMinimumSize(minWidth, minHeight);

      // 恢复窗口状态
      win.setAlwaysOnTop(false);
      win.setSkipTaskbar(false);

      // 发送事件到渲染进程，通知退出迷你模式
      win.webContents.send('mini-mode', false);

      // 应用保存的状态
      setTimeout(() => {
        if (win.isDestroyed() || !inMiniMode) return;
        // 如果有保存的位置，则应用
        if (preMiniModeState.x !== undefined && preMiniModeState.y !== undefined) {
          win.setPosition(preMiniModeState.x, preMiniModeState.y, false);
        } else {
          win.center();
        }

        win.setSize(preMiniModeState.width, preMiniModeState.height, false);
        if (preMiniModeState.isMaximized) {
          win.maximize();
        }
        setMiniMode(false);
        saveWindowState(win);

        // 应用页面缩放
        applyContentZoom(win);

        // 确保窗口大小被正确应用
        setTimeout(() => {
          if (!inMiniMode && !win.isDestroyed() && !win.isMaximized() && !win.isMinimized()) {
            // 再次验证窗口大小
            const [width, height] = win.getSize();
            if (
              Math.abs(width - preMiniModeState.width) > 2 ||
              Math.abs(height - preMiniModeState.height) > 2
            ) {
              console.log(
                `恢复后窗口大小不一致，再次调整: 当前=${width}x${height}, 目标=${preMiniModeState.width}x${preMiniModeState.height}`
              );
              win.setSize(preMiniModeState.width, preMiniModeState.height, false);
            }
          }
        }, 150);
      }, 50);
    }
  });

  ipcMain.on('update-play-state', (event, playing: boolean) => {
    if (!isTrustedMainFrame(event)) return;
    isPlaying = Boolean(playing);
    if (mainWindowInstance) {
      setThumbarButtons(mainWindowInstance);
    }
  });

  // 监听代理设置变化
  store.onDidChange('set.proxyConfig', () => {
    initializeProxy();
  });

  // 监听 macOS 下点击 Dock 图标的事件
  app.on('activate', () => {
    // 当应用被激活时，检查主窗口是否存在
    if (mainWindowInstance && !mainWindowInstance.isDestroyed()) {
      // 如果窗口存在但被隐藏，则显示窗口
      if (!mainWindowInstance.isVisible()) {
        mainWindowInstance.show();
      }
    }
  });
}

/**
 * 创建主窗口
 */
export function createMainWindow(icon: Electron.NativeImage): BrowserWindow {
  console.log('开始创建主窗口...');

  // 获取窗口创建选项
  const options = getWindowOptions();

  // 添加图标和预加载脚本（E7：启用沙箱隔离）
  options.icon = icon;
  options.webPreferences = {
    preload: join(__dirname, '../preload/index.js'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true
  };

  console.log(
    `创建窗口，使用选项: ${JSON.stringify({
      width: options.width,
      height: options.height,
      x: options.x,
      y: options.y,
      minWidth: options.minWidth,
      minHeight: options.minHeight
    })}`
  );

  // 创建窗口
  const mainWindow = new BrowserWindow(options);

  const appOrigin = (() => {
    if (!is.dev || !process.env.ELECTRON_RENDERER_URL) return null;
    try {
      return new URL(process.env.ELECTRON_RENDERER_URL).origin;
    } catch {
      return null;
    }
  })();

  const shouldOpenInBrowser = (targetUrl: string): boolean => {
    try {
      const parsedUrl = new URL(targetUrl);
      if (parsedUrl.protocol === 'mailto:' || parsedUrl.protocol === 'tel:') {
        return true;
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return false;
      }

      if (appOrigin && parsedUrl.origin === appOrigin) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  };

  const openInSystemBrowser = (targetUrl: string) => {
    shell.openExternal(targetUrl).catch((error) => {
      console.error('打开外部链接失败:', targetUrl, error);
    });
  };

  // 移除菜单
  mainWindow.removeMenu();

  // 应用初始状态 (例如最大化状态)
  applyInitialState(mainWindow);

  // 更新 preMiniModeState，以便迷你模式可以正确恢复
  const savedState = getWindowState();
  if (savedState) {
    preMiniModeState = { ...savedState };
  }

  mainWindow.on('show', () => {
    setThumbarButtons(mainWindow);
  });

  // 系统菜单和 Alt+F4 也应遵循用户选择的关闭行为。
  let askingToClose = false;
  mainWindow.on('close', (event) => {
    if (isAppQuitting) return;
    event.preventDefault();
    const action = store.get('set.closeAction', 'ask');
    if (process.platform === 'darwin' || action === 'minimize') {
      mainWindow.hide();
      return;
    }
    if (action === 'close') {
      app.quit();
      return;
    }
    if (!inMiniMode && !mainWindow.webContents.isCrashed() && !mainWindow.webContents.isLoadingMainFrame()) {
      mainWindow.webContents.send('request-close');
      return;
    }
    if (askingToClose) return;
    askingToClose = true;
    void dialog.showMessageBox(mainWindow, {
      type: 'question',
      message: '关闭小庞奶娃音乐',
      buttons: ['最小化到托盘', '退出应用', '取消'],
      cancelId: 2
    }).then(({ response }) => {
      if (mainWindow.isDestroyed()) return;
      if (response === 0) mainWindow.hide();
      if (response === 1) app.quit();
    }).finally(() => { askingToClose = false; });
  });

  mainWindow.on('ready-to-show', () => {
    const [width, height] = mainWindow.getSize();
    console.log(`窗口显示前的大小: ${width}x${height}`);

    // 强制确保窗口使用正确的大小
    if (savedState && !savedState.isMaximized) {
      mainWindow.setSize(savedState.width, savedState.height, false);
    }

    // 显示窗口
    mainWindow.show();
    // 应用页面内容缩放
    applyContentZoom(mainWindow);

    // 再次检查窗口大小是否正确应用
    setTimeout(() => {
      if (!inMiniMode && !mainWindow.isDestroyed() && !mainWindow.isMaximized()) {
        const [currentWidth, currentHeight] = mainWindow.getSize();
        if (savedState && !savedState.isMaximized) {
          if (
            Math.abs(currentWidth - savedState.width) > 2 ||
            Math.abs(currentHeight - savedState.height) > 2
          ) {
            console.log(
              `窗口大小不匹配，再次调整: 当前=${currentWidth}x${currentHeight}, 目标=${savedState.width}x${savedState.height}`
            );
            mainWindow.setSize(savedState.width, savedState.height, false);
          }
        }
      }
    }, 100);
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (appOrigin && new URL(targetUrl).origin === appOrigin) return;
    event.preventDefault();
    if (shouldOpenInBrowser(targetUrl)) openInSystemBrowser(targetUrl);
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (shouldOpenInBrowser(details.url)) {
      openInSystemBrowser(details.url);
    }
    return { action: 'deny' };
  });

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);

    // 注册快捷键 打开开发者工具
    globalShortcut.register('CommandOrControl+Shift+I', () => {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    });
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  initWindowSizeHandlers(mainWindow);

  // 保存主窗口引用并注册受信任主窗口
  mainWindowInstance = mainWindow;
  registerTrustedMainWindow(mainWindow);
  mainWindow.once('closed', () => {
    if (mainWindowInstance === mainWindow) {
      mainWindowInstance = null;
      registerTrustedMainWindow(null);
    }
  });

  return mainWindow;
}
