/**
 * Electron 渲染进程 IPC 通道白名单与受限代理工厂（零 Electron 依赖，可直接单测）
 * - 彻底移除原始 electronAPI / window.ipcRenderer 透传
 * - 严格按方向（send / sendSync / invoke / on）校验通道名
 * - 监听回调剥离原始 IpcRendererEvent（首参传 undefined），保持现有 (_, data) 签名兼容且不暴露 sender
 */

export const ALLOWED_IPC_SEND_CHANNELS = [
  'minimize-window',
  'maximize-window',
  'close-window',
  'quit-app',
  'drag-start',
  'mini-tray',
  'mini-window',
  'restore-window',
  'restart',
  'resize-window',
  'resize-mini-window',
  'open-lyric',
  'close-lyric',
  'lyric-ready',
  'send-lyric',
  'top-lyric',
  'mouseenter-lyric',
  'mouseleave-lyric',
  'lyric-drag-start',
  'lyric-drag-move',
  'lyric-drag-end',
  'set-ignore-mouse',
  'control-back',
  'update-current-song',
  'update-play-state',
  'update-remote-control-config',
  'update-gpu-acceleration',
  'change-language',
  'set-store-value',
  'open-login',
  'open-directory',
  'download-music',
  'clear-downloads-history',
  'clear-audio-cache',
  'disable-shortcuts',
  'enable-shortcuts',
  'update-shortcuts',
  'set-content-zoom',
  'reset-content-zoom',
  'show-notification'
] as const;

export const ALLOWED_IPC_SEND_SYNC_CHANNELS = [
  'get-store-value',
  'get-platform',
  'get-arch',
  'desktop-music-api',
  'secure-secret:is-available',
  'secure-secret:get-sync',
  'secure-secret:set-sync',
  'secure-secret:remove-sync'
] as const;

export const ALLOWED_IPC_INVOKE_CHANNELS = [
  'get-store-value',
  'unblock-music',
  'import-custom-api-plugin',
  'import-lx-music-script',
  'app-update:get-state',
  'app-update:check',
  'app-update:download',
  'app-update:quit-and-install',
  'app-update:open-release-page',
  'get-lyrics',
  'clear-lyrics-cache',
  'get-system-fonts',
  'get-cached-lyric',
  'cache-lyric',
  'clear-lyric-cache',
  'resolve-cached-music-url',
  'get-disk-cache-config',
  'set-disk-cache-config',
  'switch-disk-cache-directory',
  'get-disk-cache-stats',
  'clear-disk-cache',
  'get-search-suggestions',
  'lx-music-http-request',
  'lx-music-http-cancel',
  'scan-local-music',
  'scan-local-music-with-stats',
  'parse-local-music-metadata',
  'select-directory',
  'get-downloads-path',
  'get-supported-audio-formats',
  'check-file-exists',
  'check-music-downloaded',
  'check-song-downloaded',
  'get-downloaded-music',
  'delete-downloaded-music',
  'clear-downloaded-music',
  'save-lyric-file',
  'get-remote-control-config',
  'get-local-ip-addresses',
  'shortcuts:get-config',
  'shortcuts:validate',
  'shortcuts:save',
  'get-content-zoom',
  'get-system-scale-factor',
  'secure-secret:get',
  'secure-secret:set',
  'secure-secret:remove'
] as const;

export const ALLOWED_IPC_RECEIVE_CHANNELS = [
  'lyric-window-closed',
  'lyric-window-ready',
  'lyric-window-close',
  'lyric-control-back',
  'receive-lyric',
  'app-update:state',
  'language-changed',
  'send-cookies',
  'global-shortcut',
  'update-app-shortcuts',
  'shortcuts-updated',
  'gpu-acceleration-updated',
  'gpu-acceleration-update-error',
  'mini-mode',
  'request-close',
  'music-download-queued',
  'music-download-progress',
  'music-download-complete',
  'music-download-error'
] as const;

const sendSet = new Set<string>(ALLOWED_IPC_SEND_CHANNELS);
const sendSyncSet = new Set<string>(ALLOWED_IPC_SEND_SYNC_CHANNELS);
const invokeSet = new Set<string>(ALLOWED_IPC_INVOKE_CHANNELS);
const receiveSet = new Set<string>(ALLOWED_IPC_RECEIVE_CHANNELS);

export function isAllowedSendChannel(channel: unknown): channel is string {
  return typeof channel === 'string' && sendSet.has(channel);
}

export function isAllowedSendSyncChannel(channel: unknown): channel is string {
  return typeof channel === 'string' && sendSyncSet.has(channel);
}

export function isAllowedInvokeChannel(channel: unknown): channel is string {
  return typeof channel === 'string' && invokeSet.has(channel);
}

export function isAllowedReceiveChannel(channel: unknown): channel is string {
  return typeof channel === 'string' && receiveSet.has(channel);
}

export interface RawIpcRendererLike {
  send: (channel: string, ...args: any[]) => void;
  sendSync: (channel: string, ...args: any[]) => any;
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  on: (channel: string, listener: (event: any, ...args: any[]) => void) => any;
  once: (channel: string, listener: (event: any, ...args: any[]) => void) => any;
  removeListener: (channel: string, listener: (event: any, ...args: any[]) => void) => any;
  removeAllListeners: (channel: string) => any;
}

export interface RestrictedIpcRenderer {
  send: (channel: string, ...args: any[]) => void;
  sendSync: (channel: string, ...args: any[]) => any;
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  on: (channel: string, listener: (event: undefined, ...args: any[]) => void) => () => void;
  once: (channel: string, listener: (event: undefined, ...args: any[]) => void) => () => void;
  removeListener: (channel: string, listener: (event: undefined, ...args: any[]) => void) => void;
  removeAllListeners: (channel: string) => void;
}

export function createRestrictedIpcRenderer(raw: RawIpcRendererLike): RestrictedIpcRenderer {
  const listenerMap = new Map<string, WeakMap<Function, (event: any, ...args: any[]) => void>>();

  const getChannelMap = (channel: string) => {
    let map = listenerMap.get(channel);
    if (!map) {
      map = new WeakMap();
      listenerMap.set(channel, map);
    }
    return map;
  };

  return Object.freeze({
    send(channel: string, ...args: any[]) {
      if (!isAllowedSendChannel(channel)) {
        throw new Error(`未授权的 IPC send 通道: ${String(channel)}`);
      }
      raw.send(channel, ...args);
    },
    sendSync(channel: string, ...args: any[]) {
      if (!isAllowedSendSyncChannel(channel)) {
        throw new Error(`未授权的 IPC sendSync 通道: ${String(channel)}`);
      }
      return raw.sendSync(channel, ...args);
    },
    invoke(channel: string, ...args: any[]) {
      if (!isAllowedInvokeChannel(channel)) {
        return Promise.reject(new Error(`未授权的 IPC invoke 通道: ${String(channel)}`));
      }
      return raw.invoke(channel, ...args);
    },
    on(channel: string, listener: (event: undefined, ...args: any[]) => void) {
      if (!isAllowedReceiveChannel(channel)) {
        throw new Error(`未授权的 IPC 监听通道: ${String(channel)}`);
      }
      const wrapped = (_event: any, ...args: any[]) => listener(undefined, ...args);
      getChannelMap(channel).set(listener, wrapped);
      raw.on(channel, wrapped);
      return () => {
        raw.removeListener(channel, wrapped);
      };
    },
    once(channel: string, listener: (event: undefined, ...args: any[]) => void) {
      if (!isAllowedReceiveChannel(channel)) {
        throw new Error(`未授权的 IPC 监听通道: ${String(channel)}`);
      }
      const wrapped = (_event: any, ...args: any[]) => listener(undefined, ...args);
      getChannelMap(channel).set(listener, wrapped);
      raw.once(channel, wrapped);
      return () => {
        raw.removeListener(channel, wrapped);
      };
    },
    removeListener(channel: string, listener: (event: undefined, ...args: any[]) => void) {
      if (!isAllowedReceiveChannel(channel)) return;
      const wrapped = listenerMap.get(channel)?.get(listener);
      if (wrapped) {
        raw.removeListener(channel, wrapped);
        listenerMap.get(channel)?.delete(listener);
      }
    },
    removeAllListeners(channel: string) {
      if (!isAllowedReceiveChannel(channel)) return;
      raw.removeAllListeners(channel);
      listenerMap.delete(channel);
    }
  });
}
