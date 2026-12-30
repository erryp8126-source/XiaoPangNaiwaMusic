import { fileTypeFromFile } from 'file-type';
import { createReadStream, promises as fs } from 'fs';
import { extname, isAbsolute, normalize, resolve } from 'path';
import { parseFile } from 'music-metadata';
import { Readable } from 'stream';

import { isTruncatedAudioDuration } from '../../renderer/utils/audioPreview.ts';
import { isPathWithinDirectory, isUncOrDevicePath } from './filePathSafety.ts';

const audioTypes: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm'
};

export function isAudioExtension(extension: string): boolean {
  return Object.hasOwn(audioTypes, extension.toLowerCase());
}

// CDN 链接可能没有后缀，Content-Type 也可能是 application/octet-stream。
// 只允许从实际文件内容识别出的可播放扩展名进入下载目录或缓存。
export async function detectAudioExtension(filePath: string, expectedMs = 0): Promise<string> {
  const detected = await fileTypeFromFile(filePath);
  if (detected && !isAudioExtension(`.${detected.ext}`)) {
    throw new Error('下载内容不是支持的音频格式');
  }
  if (detected && !(expectedMs >= 90000)) return `.${detected.ext}`;
  const { format } = await parseFile(filePath, { skipCovers: true });
  if (isTruncatedAudioDuration(Number(format.duration) * 1000, expectedMs)) {
    throw new Error('音频时长明显不足，已放弃保存');
  }
  if (detected) return `.${detected.ext}`;
  const container = format.container || '';
  const codec = format.codec || '';
  if (/AAC/i.test(codec)) return /MP4|M4A/i.test(container) ? '.m4a' : '.aac';
  if (/MPEG.*(?:Layer 3|Layer III)|MP3/i.test(codec)) return '.mp3';
  throw new Error('无法识别下载的音频格式');
}

function getByteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || start > end) return null;
  return { start, end };
}

async function isRealPathAllowed(
  realFilePath: string,
  allowedRootsProvider?: readonly string[] | (() => readonly string[])
): Promise<boolean> {
  if (!allowedRootsProvider) return true;
  const rawRoots =
    typeof allowedRootsProvider === 'function' ? allowedRootsProvider() : allowedRootsProvider;
  if (!Array.isArray(rawRoots) || rawRoots.length === 0) return false;

  for (const rawRoot of rawRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim() || isUncOrDevicePath(rawRoot)) continue;
    let resolvedRoot: string;
    try {
      resolvedRoot = await fs.realpath(rawRoot);
    } catch {
      resolvedRoot = resolve(rawRoot);
    }
    if (isPathWithinDirectory(realFilePath, resolvedRoot)) {
      return true;
    }
  }
  return false;
}

// HTMLMediaElement 会在加载元数据和拖动进度条时按字节读取文件。
// E5: 先拒绝符号链接与 UNC/设备路径，解析 realpath 后二次校验音频后缀与允许目录白名单。
export async function serveLocalAudio(
  request: Request,
  allowedOrigin = 'null',
  allowedRootsProvider?: readonly string[] | (() => readonly string[])
): Promise<Response> {
  const origin = request.headers.get('origin');
  if (origin && origin !== allowedOrigin) return new Response(null, { status: 403 });
  const headers = new Headers({
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff'
  });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers });
  }
  try {
    // 早期下载记录使用 local://C:\...，新记录对绝对路径整体编码。
    const raw = request.url.replace(/^local:\/\/\/?/i, '');
    const decoded = decodeURIComponent(raw).replace(/^\/([a-zA-Z]:[\\/])/, '$1');
    if (isUncOrDevicePath(decoded)) {
      return new Response(null, { status: 403, headers });
    }
    const filePath = normalize(decoded);
    const extType = audioTypes[extname(filePath).toLowerCase()];
    if (
      !isAbsolute(filePath) ||
      !extType ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(filePath))
    ) {
      return new Response(null, { status: 403, headers });
    }

    // 拒绝符号链接（防止 song.mp3 -> 私钥/密钥文件 绕过后缀校验）
    const lstat = await fs.lstat(filePath);
    if (lstat.isSymbolicLink()) {
      return new Response(null, { status: 403, headers });
    }
    if (!lstat.isFile()) {
      return new Response(null, { status: 404, headers });
    }

    const realPath = await fs.realpath(filePath);
    const realType = audioTypes[extname(realPath).toLowerCase()];
    if (!realType) {
      return new Response(null, { status: 403, headers });
    }
    if (!(await isRealPathAllowed(realPath, allowedRootsProvider))) {
      return new Response(null, { status: 403, headers });
    }

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) return new Response(null, { status: 404, headers });
    const range = request.headers.get('range');
    const segment = range ? getByteRange(range, stat.size) : undefined;
    if (segment === null) {
      headers.set('Content-Range', `bytes */${stat.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Type', realType);
    headers.set('Content-Length', String(segment ? segment.end - segment.start + 1 : stat.size));
    if (segment) {
      headers.set('Content-Range', `bytes ${segment.start}-${segment.end}/${stat.size}`);
    }
    const body =
      request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(realPath, segment));
    return new Response(body as BodyInit | null, { status: segment ? 206 : 200, headers });
  } catch {
    return new Response(null, { status: 404, headers });
  }
}
