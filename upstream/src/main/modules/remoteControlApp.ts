/**
 * 桌面端远程控制 HTTP 服务核心（零 Electron 依赖，便于独立测试）(E2)
 * - 默认仅绑定 127.0.0.1；局域网访问需显式开启 allowLan
 * - 移除通配 CORS，强制校验 Host（防 DNS Rebinding）与同源 Origin
 * - 强制要求随机配对令牌 X-Remote-Token（timingSafeEqual）+ 基础限流
 * - /api/status 仅返回最小化歌曲 DTO，绝不暴露本地文件路径/音频 URL/凭据
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import type { Server } from 'node:http';
import { isIP } from 'node:net';
import express, { type Request, type Response } from 'express';

export interface RemoteControlConfig {
  enabled: boolean;
  port: number;
  allowLan: boolean;
  allowedIps: string[];
  token: string;
}

export interface RemoteSongDto {
  name: string;
  artists: Array<{ name: string }>;
  picUrl: string;
}

export const REMOTE_CONTROL_COMMANDS = {
  'toggle-play': { shortcut: 'togglePlay', message: '已发送播放/暂停指令' },
  prev: { shortcut: 'prevPlay', message: '已发送上一首指令' },
  next: { shortcut: 'nextPlay', message: '已发送下一首指令' },
  'volume-up': { shortcut: 'volumeUp', message: '已发送音量加指令' },
  'volume-down': { shortcut: 'volumeDown', message: '已发送音量减指令' },
  'toggle-favorite': { shortcut: 'toggleFavorite', message: '已发送收藏/取消收藏指令' }
} as const;

export type RemoteControlShortcut =
  (typeof REMOTE_CONTROL_COMMANDS)[keyof typeof REMOTE_CONTROL_COMMANDS]['shortcut'];

const TOKEN_FORMAT_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function generateRemoteControlToken(): string {
  return randomBytes(24).toString('hex');
}

export const defaultRemoteControlConfig: RemoteControlConfig = {
  enabled: false,
  port: 31888,
  allowLan: false,
  allowedIps: [],
  token: ''
};

export function normalizeRemoteControlConfig(
  raw: unknown,
  existing?: Partial<RemoteControlConfig>
): RemoteControlConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const portNum = Number(input.port ?? existing?.port ?? defaultRemoteControlConfig.port);
  const port =
    Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
      ? portNum
      : defaultRemoteControlConfig.port;

  const rawIps = Array.isArray(input.allowedIps)
    ? input.allowedIps
    : Array.isArray(existing?.allowedIps)
      ? existing.allowedIps
      : [];
  const allowedIps: string[] = [];
  const seenIps = new Set<string>();
  for (const item of rawIps) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/^::ffff:/i, '');
    if (!trimmed || !isIP(trimmed) || seenIps.has(trimmed)) continue;
    seenIps.add(trimmed);
    allowedIps.push(trimmed);
    if (allowedIps.length >= 64) break;
  }

  const candidateToken =
    typeof input.token === 'string' && TOKEN_FORMAT_RE.test(input.token.trim())
      ? input.token.trim()
      : typeof existing?.token === 'string' && TOKEN_FORMAT_RE.test(existing.token.trim())
        ? existing.token.trim()
        : generateRemoteControlToken();

  return {
    enabled: Boolean(input.enabled),
    port,
    allowLan: Boolean(input.allowLan),
    allowedIps,
    token: candidateToken
  };
}

export function verifyRemoteToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').trim();
  return clean === '127.0.0.1' || clean === '::1';
}

export function isAllowedRemoteHostHeader(
  hostHeader: unknown,
  port: number,
  allowLan: boolean,
  localIps: readonly string[]
): boolean {
  if (typeof hostHeader !== 'string') return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return false;

  const allowedHosts = new Set<string>([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`
  ]);
  if (allowLan) {
    for (const ip of localIps) {
      const clean = String(ip || '').trim().toLowerCase();
      if (clean && isIP(clean)) {
        allowedHosts.add(clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`);
      }
    }
  }
  return allowedHosts.has(raw);
}

function sanitizePublicCoverUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host.startsWith('127.')
    ) {
      return '';
    }
    return parsed.href;
  } catch {
    return '';
  }
}

export function sanitizeRemoteSongDto(song: unknown): RemoteSongDto | null {
  if (!song || typeof song !== 'object') return null;
  const obj = song as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.slice(0, 200) : '';
  const rawArtists = Array.isArray(obj.ar)
    ? obj.ar
    : Array.isArray(obj.artists)
      ? obj.artists
      : Array.isArray((obj.song as Record<string, unknown> | undefined)?.artists)
        ? ((obj.song as Record<string, unknown>).artists as unknown[])
        : [];
  const artists: Array<{ name: string }> = [];
  for (const artist of rawArtists) {
    if (artist && typeof artist === 'object' && typeof (artist as any).name === 'string') {
      const artistName = (artist as any).name.trim().slice(0, 120);
      if (artistName) artists.push({ name: artistName });
    }
    if (artists.length >= 16) break;
  }
  const picUrl = sanitizePublicCoverUrl(
    obj.picUrl || (obj.al as Record<string, unknown> | undefined)?.picUrl
  );
  if (!name && artists.length === 0 && !picUrl) return null;
  return {
    name: name || '未知歌曲',
    artists,
    picUrl
  };
}

export interface RemoteControlAppDeps {
  config: RemoteControlConfig;
  getPort: () => number;
  getLocalIps: () => string[];
  getIsPlaying: () => boolean;
  getCurrentSong: () => unknown;
  onCommand: (shortcut: RemoteControlShortcut) => boolean;
  getHtmlFilePath?: () => string;
  now?: () => number;
}

export function createRemoteControlApp(deps: RemoteControlAppDeps): express.Application {
  const app = express();
  const nowFn = deps.now ?? (() => Date.now());
  const requestBuckets = new Map<string, { count: number; resetAt: number }>();
  const authFailBuckets = new Map<string, { count: number; resetAt: number }>();

  const checkBucket = (
    map: Map<string, { count: number; resetAt: number }>,
    key: string,
    limit: number,
    windowMs: number
  ): boolean => {
    const now = nowFn();
    if (map.size > 512) {
      for (const [k, v] of map.entries()) {
        if (v.resetAt <= now) map.delete(k);
      }
    }
    const existing = map.get(key);
    if (!existing || existing.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= limit) return false;
    existing.count += 1;
    return true;
  };

  app.disable('x-powered-by');
  app.use(express.json({ limit: '4kb' }));

  // 安全响应头 + Host（防 DNS Rebinding）+ 同源 Origin + IP 校验 + 速率限制
  app.use((req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');

    const port = deps.getPort();
    const localIps = deps.getLocalIps();
    if (!isAllowedRemoteHostHeader(req.headers.host, port, deps.config.allowLan, localIps)) {
      res.status(403).json({ error: '非法的 Host 请求头' });
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      const expectedOrigin = `http://${String(req.headers.host || '').trim().toLowerCase()}`;
      if (String(origin).trim().toLowerCase() !== expectedOrigin) {
        res.status(403).json({ error: '禁止跨源访问远程控制服务' });
        return;
      }
    }

    const rawClientIp = req.socket.remoteAddress || req.ip || '';
    const cleanIp = rawClientIp.replace(/^::ffff:/i, '');
    if (!deps.config.allowLan) {
      if (!isLoopbackIp(cleanIp)) {
        res.status(403).json({ error: '仅允许本机回环访问' });
        return;
      }
    } else if (
      deps.config.allowedIps.length > 0 &&
      !isLoopbackIp(cleanIp) &&
      !deps.config.allowedIps.includes(cleanIp)
    ) {
      res.status(403).json({ error: '未授权的IP地址' });
      return;
    }

    if (!checkBucket(requestBuckets, cleanIp || 'unknown', 120, 60_000)) {
      res.status(429).json({ error: '请求过于频繁，请稍后重试' });
      return;
    }

    next();
  });

  // 所有 /api/* 端点强制校验随机配对 Token
  app.use('/api', (req: Request, res: Response, next) => {
    const rawClientIp = req.socket.remoteAddress || req.ip || '';
    const cleanIp = rawClientIp.replace(/^::ffff:/i, '') || 'unknown';
    const failBucket = authFailBuckets.get(cleanIp);
    if (failBucket && failBucket.resetAt > nowFn() && failBucket.count >= 20) {
      res.status(429).json({ error: '配对令牌错误次数过多，请稍后重试' });
      return;
    }

    const provided = req.header('x-remote-token');
    if (!verifyRemoteToken(provided, deps.config.token)) {
      checkBucket(authFailBuckets, cleanIp, 20, 60_000);
      res.status(401).json({ error: '缺少或无效的配对令牌' });
      return;
    }
    next();
  });

  app.get('/api/status', (_req, res) => {
    res.json({
      isPlaying: Boolean(deps.getIsPlaying()),
      currentSong: sanitizeRemoteSongDto(deps.getCurrentSong())
    });
  });

  for (const [route, meta] of Object.entries(REMOTE_CONTROL_COMMANDS)) {
    app.post(`/api/${route}`, (_req, res) => {
      if (!deps.onCommand(meta.shortcut)) {
        res.status(500).json({ error: '主窗口未初始化' });
        return;
      }
      res.json({ success: true, message: meta.message });
    });
  }

  app.get('/', (_req, res) => {
    try {
      const htmlPath = deps.getHtmlFilePath?.() || '';
      if (htmlPath && fs.existsSync(htmlPath)) {
        res.sendFile(htmlPath);
      } else {
        res.status(404).send('远程控制界面文件未找到');
      }
    } catch {
      res.status(500).send('加载远程控制界面失败');
    }
  });

  return app;
}

export function startRemoteControlServer(
  expressApp: express.Application,
  config: Pick<RemoteControlConfig, 'port' | 'allowLan'>,
  handlers?: {
    onListening?: (host: string, port: number) => void;
    onError?: (error: Error) => void;
  }
): Server {
  const bindHost = config.allowLan ? '0.0.0.0' : '127.0.0.1';
  const server = expressApp.listen(config.port, bindHost, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
    handlers?.onListening?.(bindHost, actualPort);
  });
  server.on('error', (error: Error) => {
    handlers?.onError?.(error);
  });
  return server;
}
