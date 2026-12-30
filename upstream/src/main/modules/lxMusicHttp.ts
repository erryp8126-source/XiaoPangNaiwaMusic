/**
 * 落雪音乐 HTTP 请求处理（主进程）
 * 绕过渲染进程的 CORS 限制，同时强制发送方校验、SSRF 防护、逐跳重定向验证与响应体/超时上限 (E4)
 */

import { app, ipcMain } from 'electron';

import { isTrustedMainFrame } from './ipcTrust';
import {
  executeSafeLxHttpRequest,
  type LxHttpRequestOptions,
  type LxHttpResponse
} from './lxMusicHttpCore';

interface LxHttpRequest {
  url: string;
  options: LxHttpRequestOptions;
  requestId: string;
}

const abortControllers = new Map<string, AbortController>();
let quitHookRegistered = false;

export const initLxMusicHttp = () => {
  if (!quitHookRegistered) {
    quitHookRegistered = true;
    app.once('will-quit', () => {
      cleanupLxMusicHttp();
    });
  }

  ipcMain.handle(
    'lx-music-http-request',
    async (event, request: LxHttpRequest): Promise<LxHttpResponse> => {
      if (!isTrustedMainFrame(event)) {
        throw new Error('Unauthorized IPC sender for lx-music-http-request');
      }
      if (!request || typeof request !== 'object') {
        throw new Error('Invalid LX HTTP request payload');
      }
      const { url, options, requestId } = request;
      const safeId = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : '';
      const controller = new AbortController();

      if (safeId) {
        abortControllers.set(safeId, controller);
      }

      try {
        return await executeSafeLxHttpRequest(url, options || {}, controller.signal);
      } catch (error: any) {
        console.error('[LxMusicHttp] 请求失败:', error?.message || error);
        throw error;
      } finally {
        if (safeId) {
          abortControllers.delete(safeId);
        }
      }
    }
  );

  ipcMain.handle('lx-music-http-cancel', (event, requestId: string) => {
    if (!isTrustedMainFrame(event)) return;
    const safeId = typeof requestId === 'string' ? requestId.trim() : '';
    const controller = safeId ? abortControllers.get(safeId) : undefined;
    if (controller) {
      controller.abort();
      abortControllers.delete(safeId);
    }
  });

  console.log('[LxMusicHttp] HTTP 请求处理已初始化');
};

export const cleanupLxMusicHttp = () => {
  for (const controller of abortControllers.values()) {
    controller.abort();
  }
  abortControllers.clear();
};
