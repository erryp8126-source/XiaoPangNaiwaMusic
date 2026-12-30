/**
 * Electron 主进程 IPC 发送方与 Frame 来源统一校验工具 (E1 / E7)
 */

import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';

let trustedMainWindow: BrowserWindow | null = null;
let trustedLyricWindow: BrowserWindow | null = null;

export function registerTrustedMainWindow(win: BrowserWindow | null): void {
  trustedMainWindow = win;
}

export function registerTrustedLyricWindow(win: BrowserWindow | null): void {
  trustedLyricWindow = win;
}

export function getTrustedMainWindow(): BrowserWindow | null {
  return trustedMainWindow && !trustedMainWindow.isDestroyed() ? trustedMainWindow : null;
}

export function getTrustedLyricWindow(): BrowserWindow | null {
  return trustedLyricWindow && !trustedLyricWindow.isDestroyed() ? trustedLyricWindow : null;
}

export function getExpectedRendererIndexPath(): string {
  return path.resolve(__dirname, '../renderer/index.html');
}

export function getAllowedDevRendererOrigin(): string | undefined {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!devUrl || process.env.NODE_ENV === 'production') return undefined;
  try {
    return new URL(devUrl).origin;
  } catch {
    return undefined;
  }
}

/**
 * 校验 frame URL 必须严格是本应用的 renderer/index.html（file://）或开发态 ELECTRON_RENDERER_URL 源。
 * 拒绝任意其他 file:// HTML 文件、远程站点或 iframe 子源。
 */
export function isTrustedFrameUrl(
  frameUrl: unknown,
  expectedIndexHtmlPath: string,
  devOrigin?: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (typeof frameUrl !== 'string' || !frameUrl.trim()) return false;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.protocol === 'file:') {
      const actualPath = path.resolve(fileURLToPath(parsed));
      const expectedPath = path.resolve(expectedIndexHtmlPath);
      return platform === 'win32'
        ? actualPath.toLowerCase() === expectedPath.toLowerCase()
        : actualPath === expectedPath;
    }
    if (devOrigin && parsed.origin === devOrigin) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function matchesWindowMainFrame(
  event: IpcMainEvent | IpcMainInvokeEvent,
  win: BrowserWindow | null
): boolean {
  if (!win || win.isDestroyed()) return false;
  if (event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== win.webContents.mainFrame) return false;
  return isTrustedFrameUrl(frame.url, getExpectedRendererIndexPath(), getAllowedDevRendererOrigin());
}

/** 仅允许主窗口的主框架调用（敏感 IPC 均必须校验此项） */
export function isTrustedMainFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return matchesWindowMainFrame(event, getTrustedMainWindow());
}

/** 允许主窗口或歌词副窗的主框架调用（仅限歌词同步/基础窗口控制/只读配置） */
export function isTrustedAppFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return (
    matchesWindowMainFrame(event, getTrustedMainWindow()) ||
    matchesWindowMainFrame(event, getTrustedLyricWindow())
  );
}
