import { app, type BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, safeStorage } from 'electron';
import path from 'node:path';

import { createSecureSecretVault, type SecureSecretVault } from './secureSecretVault';

const SYNC_CHANNELS = [
  'secure-secret:is-available',
  'secure-secret:get-sync',
  'secure-secret:set-sync',
  'secure-secret:remove-sync'
] as const;

const ASYNC_CHANNELS = [
  'secure-secret:get',
  'secure-secret:set',
  'secure-secret:remove'
] as const;

/**
 * 初始化桌面端系统加密凭据存储（Windows DPAPI / macOS Keychain / Linux Libsecret）。
 * 严格校验 IPC 调用来源仅限主窗口主框架。
 */
export function initializeSecureSecretStore(
  getMainWindow: () => BrowserWindow | null
): SecureSecretVault {
  const vault = createSecureSecretVault({
    filePath: path.join(app.getPath('userData'), 'cloud-sync-secrets.v1.json'),
    cryptoBackend: {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (plainText: string) => safeStorage.encryptString(plainText),
      decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted)
    }
  });

  const isTrustedEvent = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return false;
    return event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  };

  for (const channel of SYNC_CHANNELS) {
    ipcMain.removeAllListeners(channel);
  }
  for (const channel of ASYNC_CHANNELS) {
    ipcMain.removeHandler(channel);
  }

  ipcMain.on('secure-secret:is-available', (event) => {
    event.returnValue = isTrustedEvent(event) ? vault.isAvailable() : false;
  });

  ipcMain.on('secure-secret:get-sync', (event, key: unknown) => {
    event.returnValue =
      isTrustedEvent(event) && typeof key === 'string' ? vault.getSecret(key) : '';
  });

  ipcMain.on('secure-secret:set-sync', (event, key: unknown, value: unknown) => {
    event.returnValue =
      isTrustedEvent(event) && typeof key === 'string' && typeof value === 'string'
        ? vault.setSecret(key, value)
        : false;
  });

  ipcMain.on('secure-secret:remove-sync', (event, key: unknown) => {
    event.returnValue =
      isTrustedEvent(event) && typeof key === 'string' ? vault.removeSecret(key) : false;
  });

  ipcMain.handle('secure-secret:get', (event, key: unknown) => {
    if (!isTrustedEvent(event) || typeof key !== 'string') return '';
    return vault.getSecret(key);
  });

  ipcMain.handle('secure-secret:set', (event, key: unknown, value: unknown) => {
    if (!isTrustedEvent(event) || typeof key !== 'string' || typeof value !== 'string') {
      return false;
    }
    return vault.setSecret(key, value);
  });

  ipcMain.handle('secure-secret:remove', (event, key: unknown) => {
    if (!isTrustedEvent(event) || typeof key !== 'string') return false;
    return vault.removeSecret(key);
  });

  return vault;
}
