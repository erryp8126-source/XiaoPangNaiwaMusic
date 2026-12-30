/**
 * 桌面端文件系统路径安全、文件名净化与 electron-store 读写白名单校验（零 Electron 依赖）
 * - E1: 限制 set-store-value / get-store-value 仅访问显式白名单键并做 schema 校验，彻底阻止伪造 downloadedSongs / remoteControl
 * - E5/E6: 阻断 UNC/设备路径、路径穿越、控制字符/双向控制符、尾随点与 Windows 保留设备名
 */

import * as path from 'node:path';

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*]/g;

export function isUncOrDevicePath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true;
  const trimmed = rawPath.trim();
  if (!trimmed) return true;
  // Windows UNC (\\server\share or //server/share) and extended/device paths (\\?\, \\.\)
  if (/^(?:\\\\|\/\/)/.test(trimmed)) return true;
  return false;
}

export function isSafeLocalPath(
  rawPath: unknown,
  platform: NodeJS.Platform = process.platform
): rawPath is string {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (CONTROL_AND_BIDI_RE.test(trimmed)) return false;
  CONTROL_AND_BIDI_RE.lastIndex = 0;
  if (isUncOrDevicePath(trimmed)) return false;
  if (platform === 'win32') {
    if (!/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  } else {
    if (!path.posix.isAbsolute(trimmed)) return false;
  }
  return true;
}

export function sanitizeFilename(filename: unknown, maxLength = 180): string {
  const raw = typeof filename === 'string' ? filename : String(filename ?? '');
  let cleaned = raw
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(ILLEGAL_FILENAME_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim();

  // Windows silently strips trailing dots and spaces, and leading dots can hide files or look like traversal.
  cleaned = cleaned.replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'untitled';
  }

  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[.\s]+$/g, '');
  }

  return cleaned || 'untitled';
}

export function isPathWithinDirectory(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!targetPath || !rootDir) return false;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normTarget = pathImpl.resolve(targetPath);
  const normRoot = pathImpl.resolve(rootDir);
  const cmpTarget = platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  if (cmpTarget === cmpRoot) return true;
  const rel = pathImpl.relative(cmpRoot, cmpTarget);
  return Boolean(rel) && !rel.startsWith('..') && !pathImpl.isAbsolute(rel);
}

export function resolveSafeChildPath(
  baseDir: string,
  childFilename: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!isSafeLocalPath(baseDir, platform)) return null;
  if (typeof childFilename !== 'string' || !childFilename.trim()) return null;
  if (
    childFilename.includes('/') ||
    childFilename.includes('\\') ||
    childFilename.includes('\0') ||
    childFilename === '.' ||
    childFilename === '..'
  ) {
    return null;
  }
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolvedBase = pathImpl.resolve(baseDir);
  const resolvedChild = pathImpl.resolve(resolvedBase, childFilename);
  if (!isPathWithinDirectory(resolvedChild, resolvedBase, platform)) return null;
  if (
    (platform === 'win32' ? resolvedChild.toLowerCase() : resolvedChild) ===
    (platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase)
  ) {
    return null;
  }
  return resolvedChild;
}

// ==================== electron-store IPC 读写白名单 (E1) ====================

export const ALLOWED_STORE_READ_KEYS = new Set<string>([
  'set',
  'shortcuts',
  'set.downloadPath',
  'set.downloadNameFormat',
  'set.downloadSeparator',
  'set.downloadSaveLyric'
]);

const ALLOWED_STORE_WRITE_KEYS = new Set<string>([
  'set',
  'set.downloadPath',
  'set.downloadNameFormat',
  'set.downloadSeparator',
  'set.downloadSaveLyric'
]);

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_SET_FIELDS = new Set<string>([
  'isProxy',
  'proxyConfig',
  'enableRealIP',
  'realIP',
  'noAnimate',
  'animationSpeed',
  'author',
  'authorUrl',
  'musicApiPort',
  'closeAction',
  'musicQuality',
  'lyricTranslationEngine',
  'fontFamily',
  'fontScope',
  'autoPlay',
  'launchHomeMode',
  'launchAutoPlayMode',
  'downloadPath',
  'downloadNameFormat',
  'downloadSeparator',
  'downloadSaveLyric',
  'language',
  'alwaysShowDownloadButton',
  'unlimitedDownload',
  'enableMusicUnblock',
  'enabledMusicSources',
  'showTopAction',
  'contentZoomFactor',
  'autoTheme',
  'manualTheme',
  'isMenuExpanded',
  'customApiPlugin',
  'customApiPluginName',
  'lxMusicScripts',
  'activeLxMusicApiId',
  'enableGpuAcceleration',
  'powerSavingMode',
  'enableDiskCache',
  'enableDynamicBackground',
  'enableAmllLyrics',
  'crossfadeEnabled',
  'crossfadeDurationSec',
  'volumeNormalizationEnabled',
  'diskCacheDir',
  'diskCacheMaxSizeMB',
  'diskCacheCleanupPolicy',
  'tabletMode'
]);

export function isAllowedStoreReadKey(key: unknown): key is string {
  return typeof key === 'string' && ALLOWED_STORE_READ_KEYS.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function sanitizeProxyConfig(
  raw: unknown,
  fallback?: Record<string, unknown>
): Record<string, unknown> {
  const base = isPlainObject(fallback)
    ? fallback
    : { enable: false, protocol: 'http', host: '127.0.0.1', port: 7890 };
  if (!isPlainObject(raw)) return { ...base };
  const protocolRaw = typeof raw.protocol === 'string' ? raw.protocol.trim().toLowerCase() : '';
  const protocol = ['http', 'https', 'socks5', ''].includes(protocolRaw)
    ? protocolRaw
    : String(base.protocol || 'http');
  const hostRaw = typeof raw.host === 'string' ? raw.host.trim() : '';
  const host =
    hostRaw.length <= 255 && !/[\s/\\@:?#\u0000-\u001f]/.test(hostRaw)
      ? hostRaw
      : String(base.host || '');
  const portNum = Number(raw.port);
  const port =
    Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535
      ? portNum
      : Number(base.port) || 7890;
  return {
    enable: Boolean(raw.enable),
    protocol,
    host,
    port
  };
}

export function sanitizeStoreWrite(
  key: unknown,
  value: unknown,
  existingSet?: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): { ok: true; key: string; value: unknown } | { ok: false; reason: string } {
  if (typeof key !== 'string' || !ALLOWED_STORE_WRITE_KEYS.has(key)) {
    return { ok: false, reason: `禁止写入未授权配置键: ${String(key)}` };
  }

  if (key === 'set.downloadPath') {
    if (value === '') return { ok: true, key, value: '' };
    if (!isSafeLocalPath(value, platform)) {
      return { ok: false, reason: '非法的下载目录路径' };
    }
    return { ok: true, key, value: value.trim() };
  }

  if (key === 'set.downloadNameFormat') {
    if (typeof value !== 'string' || value.length > 120 || /[/\\\0]|\.\./.test(value)) {
      return { ok: false, reason: '非法的下载文件名模板' };
    }
    return { ok: true, key, value };
  }

  if (key === 'set.downloadSeparator') {
    if (typeof value !== 'string' || value.length > 16 || /[/\\\0]/.test(value)) {
      return { ok: false, reason: '非法的下载分隔符' };
    }
    return { ok: true, key, value };
  }

  if (key === 'set.downloadSaveLyric') {
    if (typeof value !== 'boolean') {
      return { ok: false, reason: 'downloadSaveLyric 必须为布尔值' };
    }
    return { ok: true, key, value };
  }

  // key === 'set'
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'set 配置必须为普通对象' };
  }

  const sanitized: Record<string, unknown> = isPlainObject(existingSet) ? { ...existingSet } : {};
  for (const [field, fieldVal] of Object.entries(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(field) || !ALLOWED_SET_FIELDS.has(field)) {
      continue;
    }
    switch (field) {
      case 'downloadPath':
        if (fieldVal === '' || isSafeLocalPath(fieldVal, platform)) {
          sanitized.downloadPath = typeof fieldVal === 'string' ? fieldVal.trim() : '';
        }
        break;
      case 'diskCacheDir':
        if (fieldVal === '' || isSafeLocalPath(fieldVal, platform)) {
          sanitized.diskCacheDir = typeof fieldVal === 'string' ? fieldVal.trim() : '';
        }
        break;
      case 'proxyConfig':
        sanitized.proxyConfig = sanitizeProxyConfig(
          fieldVal,
          existingSet?.proxyConfig as Record<string, unknown> | undefined
        );
        break;
      case 'musicApiPort': {
        const port = Number(fieldVal);
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
          sanitized.musicApiPort = port;
        }
        break;
      }
      case 'closeAction':
        if (fieldVal === 'ask' || fieldVal === 'minimize' || fieldVal === 'close') {
          sanitized.closeAction = fieldVal;
        }
        break;
      case 'fontScope':
        if (fieldVal === 'global' || fieldVal === 'lyric') {
          sanitized.fontScope = fieldVal;
        }
        break;
      case 'diskCacheCleanupPolicy':
        if (fieldVal === 'lru' || fieldVal === 'fifo') {
          sanitized.diskCacheCleanupPolicy = fieldVal;
        }
        break;
      case 'diskCacheMaxSizeMB': {
        const mb = Number(fieldVal);
        if (Number.isFinite(mb) && mb >= 256 && mb <= 102400) {
          sanitized.diskCacheMaxSizeMB = Math.round(mb);
        }
        break;
      }
      case 'downloadNameFormat':
        if (typeof fieldVal === 'string' && fieldVal.length <= 120 && !/[/\\\0]|\.\./.test(fieldVal)) {
          sanitized.downloadNameFormat = fieldVal;
        }
        break;
      case 'downloadSeparator':
        if (typeof fieldVal === 'string' && fieldVal.length <= 16 && !/[/\\\0]/.test(fieldVal)) {
          sanitized.downloadSeparator = fieldVal;
        }
        break;
      default:
        sanitized[field] = fieldVal;
        break;
    }
  }

  return { ok: true, key: 'set', value: sanitized };
}
