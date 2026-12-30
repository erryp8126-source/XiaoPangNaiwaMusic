import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { app, dialog, ipcMain, nativeImage, Notification, protocol, shell } from 'electron';
import Store from 'electron-store';
import { FlacTagMap, writeFlacTags } from 'flac-tagger';
import * as fs from 'fs';
import * as NodeID3 from 'node-id3';
import * as os from 'os';
import * as path from 'path';

import { getDesktopMusicApi } from '../server';
import { getStore } from './config';
import {
  downloadFileState, downloadKey, DownloadQueue, existingDownloadResult, findDownloadedSong
} from './downloadQueue';
import { downloadCover, downloadResource, MAX_AUDIO_BYTES, MAX_COVER_BYTES } from './downloadResource';
import {
  isPathWithinDirectory,
  isSafeLocalPath,
  isUncOrDevicePath,
  resolveSafeChildPath,
  sanitizeFilename
} from './filePathSafety';
import { isTrustedMainFrame } from './ipcTrust';
import { detectAudioExtension, isAudioExtension, serveLocalAudio } from './localAudio';

const MAX_LYRIC_FILE_BYTES = 2 * 1024 * 1024;

export function registerAllowedLocalAudioDir(dirPath: string): void {
  if (!isSafeLocalPath(dirPath)) return;
  try {
    const store = getStore() as any;
    if (!store) return;
    const normalized = path.resolve(dirPath.trim());
    const existing = store.get('allowedLocalAudioDirs', []) as unknown;
    const list = Array.isArray(existing)
      ? existing.filter((item): item is string => typeof item === 'string' && isSafeLocalPath(item))
      : [];
    const exists = list.some((item) =>
      process.platform === 'win32'
        ? path.resolve(item).toLowerCase() === normalized.toLowerCase()
        : path.resolve(item) === normalized
    );
    if (!exists) {
      list.push(normalized);
      store.set('allowedLocalAudioDirs', list.slice(-64));
    }
  } catch {
    // ignore store write failures
  }
}

export function getAllowedLocalAudioRoots(): string[] {
  const roots = new Set<string>();
  const addRoot = (candidate: unknown) => {
    if (typeof candidate === 'string' && isSafeLocalPath(candidate)) {
      roots.add(path.resolve(candidate.trim()));
    }
  };
  try {
    addRoot(app.getPath('downloads'));
    const userData = app.getPath('userData');
    addRoot(path.join(userData, 'cache'));
    addRoot(path.join(userData, 'AudioCache'));
  } catch {
    // ignore
  }
  try {
    const store = getStore() as any;
    if (store) {
      addRoot(store.get('set.downloadPath'));
      addRoot(store.get('set.diskCacheDir'));
      const savedDirs = store.get('allowedLocalAudioDirs', []) as unknown;
      if (Array.isArray(savedDirs)) {
        for (const dir of savedDirs) addRoot(dir);
      }
      const downloaded = store.get('downloadedSongs', {}) as Record<string, any>;
      if (downloaded && typeof downloaded === 'object') {
        for (const key of Object.keys(downloaded)) {
          if (isSafeLocalPath(key)) {
            addRoot(path.dirname(key));
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return Array.from(roots);
}

function isPathInAllowedRoots(targetPath: string): boolean {
  if (!isSafeLocalPath(targetPath)) return false;
  const resolved = path.resolve(targetPath);
  return getAllowedLocalAudioRoots().some((root) => isPathWithinDirectory(resolved, root));
}

const downloadQueue = new DownloadQueue(3);

// 创建一个store实例用于存储下载历史
const downloadStore = new Store({
  name: 'downloads',
  defaults: {
    history: []
  }
});

// 创建一个store实例用于存储音频缓存
const audioCacheStore = new Store({
  name: 'audioCache',
  defaults: {
    cache: {}
  }
});

// 保存已发送通知的文件，避免重复通知
const sentNotifications = new Map();

/**
 * 初始化文件管理相关的IPC监听
 */
export function initializeFileManager() {
  // 注册本地文件协议（E5：限制为非符号链接音频且位于主进程受控目录白名单内）
  const devOrigin = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : undefined;
  protocol.handle('local', (request) =>
    serveLocalAudio(request, devOrigin, getAllowedLocalAudioRoots)
  );

  // 检查文件是否存在（E6：禁止 UNC/设备路径与白名单外任意路径探测）
  ipcMain.handle('check-file-exists', (event, filePath) => {
    if (!isTrustedMainFrame(event)) return false;
    if (!isSafeLocalPath(filePath) || !isPathInAllowedRoots(filePath)) return false;
    try {
      return fs.existsSync(path.resolve(filePath));
    } catch (error) {
      console.error('Error checking if file exists:', error);
      return false;
    }
  });

  // 获取支持的音频格式列表
  ipcMain.handle('get-supported-audio-formats', (event) => {
    if (!isTrustedMainFrame(event)) return { formats: [], default: 'mp3' };
    return {
      formats: [
        { ext: 'mp3', name: 'MP3' },
        { ext: 'm4a', name: 'M4A/AAC' },
        { ext: 'flac', name: 'FLAC' },
        { ext: 'wav', name: 'WAV' },
        { ext: 'ogg', name: 'OGG Vorbis' },
        { ext: 'aac', name: 'AAC' }
      ],
      default: 'mp3'
    };
  });

  // 通用的选择目录处理
  ipcMain.handle('select-directory', async (event) => {
    if (!isTrustedMainFrame(event)) return { canceled: true, filePaths: [] };
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: '选择目录'
    });
    if (!result.canceled && result.filePaths.length > 0) {
      for (const selected of result.filePaths) {
        registerAllowedLocalAudioDir(selected);
      }
    }
    return result;
  });

  // 通用的打开目录处理（E6：阻断 UNC/SMB 外连与任意可执行文件打开，仅允许受控目录/已下载文件）
  ipcMain.on('open-directory', (event, filePath) => {
    if (!isTrustedMainFrame(event)) return;
    try {
      if (!isSafeLocalPath(filePath) || !isPathInAllowedRoots(filePath)) {
        console.warn('拒绝打开未授权或非法路径');
        return;
      }

      const normalizedPath = path.resolve(filePath);
      const lstat = fs.lstatSync(normalizedPath);
      if (lstat.isSymbolicLink()) {
        console.warn('拒绝打开符号链接路径');
        return;
      }

      if (lstat.isDirectory()) {
        void shell.openPath(normalizedPath);
      } else if (lstat.isFile()) {
        shell.showItemInFolder(normalizedPath);
      }
    } catch (error) {
      console.error('打开路径失败:', error);
    }
  });

  // 获取默认下载路径
  ipcMain.handle('get-downloads-path', (event) => {
    if (!isTrustedMainFrame(event)) return '';
    return app.getPath('downloads');
  });

  // 下载音乐处理
  ipcMain.on('download-music', handleDownloadRequest);

  // 检查文件是否已下载（E6：防 ../ 路径穿越）
  ipcMain.handle('check-music-downloaded', (event, filename: string) => {
    if (!isTrustedMainFrame(event) || typeof filename !== 'string') return false;
    const store = getStore();
    const downloadPath = (store.get('set.downloadPath') as string) || app.getPath('downloads');
    const safeName = sanitizeFilename(filename);
    const filePath = resolveSafeChildPath(downloadPath, `${safeName}.mp3`);
    if (!filePath) return false;
    return fs.existsSync(filePath);
  });

  // 删除已下载的音乐（E1/E6：校验发送方、主进程自有下载索引、非符号链接与音频后缀）
  ipcMain.handle('delete-downloaded-music', async (event, filePath: string) => {
    if (!isTrustedMainFrame(event) || !isSafeLocalPath(filePath)) return false;
    try {
      const store = getStore() as any;
      const songs = store.get('downloadedSongs', {}) as Record<string, any>;
      if (!Object.hasOwn(songs, filePath) || songs[filePath]?.path !== filePath) return false;
      const lstat = await fs.promises.lstat(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return false;
      const realPath = await fs.promises.realpath(filePath);
      if (!isAudioExtension(path.extname(realPath))) return false;
      await fs.promises.unlink(realPath);
      const latest = store.get('downloadedSongs', {}) as Record<string, any>;
      delete latest[filePath];
      store.set('downloadedSongs', latest);
      return true;
    } catch (error) {
      console.error('Error deleting file:', error);
      return false;
    }
  });

  // 获取已下载音乐列表
  ipcMain.handle('get-downloaded-music', async (event) => {
    if (!isTrustedMainFrame(event)) return [];
    try {
      const store = getStore() as any;
      const songInfos = store.get('downloadedSongs', {}) as Record<string, any>;

      // 异步处理文件存在性检查
      const entriesArray = Object.entries(songInfos);
      const validEntriesPromises = await Promise.all(
        entriesArray.map(async ([path, info]) => {
          try {
            const exists = await fs.promises
              .access(path)
              .then(() => true)
              .catch(() => false);
            return exists ? info : null;
          } catch (error) {
            console.error('Error checking file existence:', error);
            return null;
          }
        })
      );

      // 过滤有效的歌曲并排序
      const validSongs = validEntriesPromises
        .filter((song) => song !== null)
        .sort((a, b) => (b.downloadTime || 0) - (a.downloadTime || 0));

      // 异步检查期间可能有新下载完成，不能用旧列表覆盖最新记录。
      const missing = entriesArray.filter((_, i) => validEntriesPromises[i] === null);
      if (missing.length) {
        const latest = store.get('downloadedSongs', {}) as Record<string, any>;
        let changed = false;
        for (const [file, previous] of missing) {
          if (latest[file]?.downloadTime !== previous.downloadTime) continue;
          if (downloadFileState(file) === 'missing') {
            delete latest[file];
            changed = true;
          }
        }
        if (changed) store.set('downloadedSongs', latest);
      }

      return validSongs;
    } catch (error) {
      console.error('Error getting downloaded music:', error);
      throw error;
    }
  });

  // 检查歌曲是否已下载并返回本地路径
  ipcMain.handle('check-song-downloaded', (event, songId: number | string) => {
    if (!isTrustedMainFrame(event)) {
      return { isDownloaded: false, localPath: '', songInfo: null };
    }
    const match = lookupDownload(songId);
    return {
      isDownloaded: Boolean(match),
      localPath: match ? `local:///${encodeURIComponent(match.path)}` : '',
      songInfo: match?.info ?? null
    };
  });

  // 保存歌词文件
  ipcMain.handle(
    'save-lyric-file',
    async (event, { filename, lrcContent }: { filename: string; lrcContent: string }) => {
      if (!isTrustedMainFrame(event)) return { success: false, error: '未授权请求' };
      try {
        if (typeof lrcContent !== 'string' || Buffer.byteLength(lrcContent, 'utf8') > MAX_LYRIC_FILE_BYTES) {
          return { success: false, error: '歌词内容无效或超过大小限制' };
        }
        const configStore = getStore();
        const downloadPath =
          (configStore.get('set.downloadPath') as string) || app.getPath('downloads');
        const sanitizedName = sanitizeFilename(filename);
        let filePath = resolveSafeChildPath(downloadPath, `${sanitizedName}.lrc`);
        if (!filePath) return { success: false, error: '无效的保存路径' };

        // 文件已存在时添加序号
        let counter = 1;
        while (fs.existsSync(filePath)) {
          const nextPath = resolveSafeChildPath(downloadPath, `${sanitizedName} (${counter}).lrc`);
          if (!nextPath) return { success: false, error: '无效的保存路径' };
          filePath = nextPath;
          counter++;
        }

        await fs.promises.writeFile(filePath, lrcContent, 'utf-8');
        return { success: true, path: filePath };
      } catch (error: any) {
        console.error('保存歌词文件失败:', error);
        return { success: false, error: error.message };
      }
    }
  );

  // 添加清除下载历史的处理函数
  ipcMain.on('clear-downloads-history', (event) => {
    if (!isTrustedMainFrame(event)) return;
    downloadStore.set('history', []);
  });

  // 添加清除已下载音乐记录的处理函数
  ipcMain.handle('clear-downloaded-music', (event) => {
    if (!isTrustedMainFrame(event)) return false;
    const store = getStore() as any;
    store.set('downloadedSongs', {});
    return true;
  });

  // 添加清除音频缓存的处理函数
  ipcMain.on('clear-audio-cache', (event) => {
    if (!isTrustedMainFrame(event)) return;
    audioCacheStore.set('cache', {});
    // 清除临时音频文件目录
    const tempDir = path.join(app.getPath('userData'), 'AudioCache');
    if (fs.existsSync(tempDir)) {
      try {
        fs.readdirSync(tempDir).forEach((file) => {
          const filePath = path.join(tempDir, file);
          if (file.endsWith('.mp3') || file.endsWith('.m4a')) {
            fs.unlinkSync(filePath);
          }
        });
      } catch (error) {
        console.error('清除音频缓存文件失败:', error);
      }
    }
  });

  // 处理导入自定义API插件的请求
  ipcMain.handle('import-custom-api-plugin', async (event) => {
    if (!isTrustedMainFrame(event)) return null;
    const result = await dialog.showOpenDialog({
      title: '选择自定义音源配置文件',
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
      properties: ['openFile']
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const filePath = result.filePaths[0];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');

      // 基础验证，确保它是个合法的JSON并且包含关键字段
      const pluginData = JSON.parse(fileContent);
      if (!pluginData.name || !pluginData.apiUrl) {
        throw new Error('无效的插件文件，缺少 name 或 apiUrl 字段。');
      }

      return {
        name: pluginData.name,
        content: fileContent // 返回完整的JSON字符串
      };
    } catch (error: any) {
      console.error('读取或解析插件文件失败:', error);
      // 向渲染进程抛出错误，以便UI可以显示提示
      throw new Error(`文件读取或解析失败: ${error.message}`);
    }
  });

  // 处理导入落雪音源脚本的请求
  ipcMain.handle('import-lx-music-script', async (event) => {
    if (!isTrustedMainFrame(event)) return null;
    const result = await dialog.showOpenDialog({
      title: '选择落雪音源脚本文件',
      filters: [{ name: 'JavaScript Files', extensions: ['js'] }],
      properties: ['openFile']
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const filePath = result.filePaths[0];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');

      // 验证脚本格式：检查是否包含落雪音源特征
      if (
        !fileContent.includes('globalThis.lx') &&
        !fileContent.includes('lx.on') &&
        !fileContent.includes('EVENT_NAMES')
      ) {
        throw new Error('无效的落雪音源脚本，未找到 globalThis.lx 相关代码。');
      }

      // 检查是否包含必要的元信息注释
      const hasMetaComment = fileContent.includes('@name');
      if (!hasMetaComment) {
        console.warn('警告: 脚本缺少 @name 元信息注释');
      }

      return {
        name: path.basename(filePath, '.js'),
        content: fileContent
      };
    } catch (error: any) {
      console.error('读取落雪音源脚本失败:', error);
      throw new Error(`脚本读取失败: ${error.message}`);
    }
  });
}

type DownloadRequest = {
  url: string;
  filename: string;
  requestId?: string;
  songInfo?: any;
  type?: string;
};

function lookupDownload(id: unknown) {
  const store = getStore();
  const records = store.get('downloadedSongs', {}) as Record<string, any>;
  return findDownloadedSong(records, id, (latest) => store.set('downloadedSongs', latest));
}

function handleDownloadRequest(event: Electron.IpcMainEvent, request: DownloadRequest) {
  if (!isTrustedMainFrame(event)) return;
  const { filename, requestId, songInfo } = request;
  // 排队中的任务保留各自发起窗口的回复通道。窗口关闭不能导致已写好的文件被回滚。
  const reply = (channel: string, data: Record<string, unknown>) => {
    try {
      if (!event.sender.isDestroyed()) event.reply(channel, { ...data, filename, requestId });
    } catch (error) {
      console.warn('下载窗口已关闭，无法发送状态', error);
    }
  };
  const fail = (error: unknown) =>
    reply('music-download-error', {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    });

  try {
    const existing = lookupDownload(songInfo?.id);
    if (existing) return reply('music-download-complete', existingDownloadResult(existing));
    if (!request.url || !filename?.trim()) return fail('音频地址或文件名为空');
    const accepted = downloadQueue.enqueue(
      downloadKey(request),
      () => downloadMusic(reply, request),
      fail
    );
    if (!accepted) return fail('该歌曲已在下载队列中');
    reply('music-download-queued', { songInfo });
  } catch (error) {
    fail(error);
  }
}

/**
 * 下载音乐和歌词
 */
async function downloadMusic(
  reply: (channel: string, data: Record<string, unknown>) => void,
  { url, filename, songInfo }: DownloadRequest
) {
  let finalFilePath = '';
  let tempFilePath = '';

  try {
    // 使用配置Store来获取设置
    const configStore = getStore();
    const downloadPath =
      (configStore.get('set.downloadPath') as string) || app.getPath('downloads');

    // 获取文件名格式设置
    const nameFormat =
      (configStore.get('set.downloadNameFormat') as string) || '{songName} - {artistName}';

    // 根据格式创建文件名
    let formattedFilename = filename;
    if (songInfo) {
      // 准备替换变量
      const artistName = songInfo.ar?.map((a: any) => a.name).join('、') || '未知艺术家';
      const songName = songInfo.name || filename;
      const albumName = songInfo.al?.name || '未知专辑';

      // 应用自定义格式
      formattedFilename = nameFormat
        .replace(/\{songName\}/g, songName)
        .replace(/\{artistName\}/g, artistName)
        .replace(/\{albumName\}/g, albumName);
    }

    // 清理文件名中的非法字符
    const sanitizedFilename = sanitizeFilename(formattedFilename);

    // 创建临时文件路径 (在系统临时目录中创建)
    const tempDir = path.join(os.tmpdir(), 'AlgerMusicPlayerTemp');

    // 确保临时目录存在
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    tempFilePath = path.join(tempDir, `${randomUUID()}.tmp`);

    // 开始下载到临时文件
    const received = await downloadResource(url, () => fs.createWriteStream(tempFilePath, { flags: 'wx' }), {
      timeout: 30000,
      maxBytes: MAX_AUDIO_BYTES,
      onProgress(loaded, total) {
        reply('music-download-progress', {
          filename,
          progress: total ? Math.min(99, Math.floor((loaded / total) * 100)) : 0,
          loaded,
          total,
          path: tempFilePath,
          status: 'downloading',
          songInfo: songInfo || {
            name: filename,
            ar: [{ name: '本地音乐' }],
            picUrl: '/images/default_cover.png'
          }
        });
      }
    });
    const stats = fs.statSync(tempFilePath);
    if (stats.size !== received) throw new Error('文件下载不完整');

    const fileExtension = await detectAudioExtension(
      tempFilePath,
      songInfo?.isPodcast ? 0 : Number(songInfo?.dt || songInfo?.duration || songInfo?.song?.duration || 0)
    );

    // 使用检测到的文件扩展名创建最终文件路径（确保落在下载目录内）
    const filePath = resolveSafeChildPath(downloadPath, `${sanitizedFilename}${fileExtension}`);
    if (!filePath || isUncOrDevicePath(downloadPath)) {
      throw new Error('非法的下载保存路径');
    }

    // 检查文件是否已存在，如果存在则添加序号
    let candidate = filePath;
    let counter = 1;
    while (true) {
      try {
        fs.copyFileSync(tempFilePath, candidate, fs.constants.COPYFILE_EXCL);
        finalFilePath = candidate;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const nextCandidate = resolveSafeChildPath(
          downloadPath,
          `${sanitizedFilename} (${counter++})${fileExtension}`
        );
        if (!nextCandidate) throw new Error('非法的下载保存路径');
        candidate = nextCandidate;
      }
    }
    fs.unlinkSync(tempFilePath); // 删除临时文件

    // 下载歌词
    let lyricData = null;
    let lyricsContent = '';
    try {
      if (songInfo?.id && /^\d+$/.test(String(songInfo.id))) {
        const { baseURL, token } = getDesktopMusicApi();
        const lyricsResponse = await axios.get(`${baseURL}/lyric/new`, {
          headers: { 'X-Alger-Token': token },
          params: { id: songInfo.id },
          timeout: 10000,
          proxy: false,
          maxRedirects: 0
        });
        if (lyricsResponse.data && (lyricsResponse.data.lrc || lyricsResponse.data.tlyric)) {
          lyricData = lyricsResponse.data;

          // 处理歌词内容
          if (lyricsResponse.data.lrc && lyricsResponse.data.lrc.lyric) {
            lyricsContent = lyricsResponse.data.lrc.lyric;

            // 如果有翻译歌词，合并到主歌词中
            if (lyricsResponse.data.tlyric && lyricsResponse.data.tlyric.lyric) {
              // 解析原歌词和翻译
              const originalLyrics = parseLyrics(lyricsResponse.data.lrc.lyric);
              const translatedLyrics = parseLyrics(lyricsResponse.data.tlyric.lyric);

              // 合并歌词
              const mergedLyrics = mergeLyrics(originalLyrics, translatedLyrics);
              lyricsContent = mergedLyrics;
            }
          }

          console.log('歌词已准备好，将写入元数据');
        }
      }
    } catch (lyricError) {
      console.error('下载歌词失败:', lyricError);
      // 继续处理，不影响音乐下载
    }

    // 下载封面
    let coverImageBuffer: Buffer | null = null;
    try {
      if (songInfo?.picUrl || songInfo?.al?.picUrl) {
        const picUrl = songInfo.picUrl || songInfo.al?.picUrl;
        if (picUrl && picUrl !== '/images/default_cover.png') {
          // 处理 base64 Data URL（本地音乐扫描提取的封面）
          if (picUrl.startsWith('data:')) {
            const base64Match = picUrl.match(/^data:[^;]+;base64,(.+)$/);
            if (base64Match && Buffer.byteLength(base64Match[1], 'base64') <= MAX_COVER_BYTES) {
              coverImageBuffer = Buffer.from(base64Match[1], 'base64');
              console.log('从 base64 Data URL 提取封面');
            }
          } else {
            const originalCoverBuffer = await downloadCover(picUrl.replace(/^http:/, 'https:'));
            const TWO_MB = 2 * 1024 * 1024;
            // 检查图片大小是否超过2MB
            if (originalCoverBuffer.length > TWO_MB) {
              const originalSizeMB = (originalCoverBuffer.length / (1024 * 1024)).toFixed(2);
              console.log(`封面图大于2MB (${originalSizeMB} MB)，开始压缩...`);
              try {
                // 使用 Electron nativeImage 进行压缩
                const image = nativeImage.createFromBuffer(originalCoverBuffer);
                const size = image.getSize();

                // 计算新尺寸，保持宽高比，最大1600px
                const maxSize = 1600;
                let newWidth = size.width;
                let newHeight = size.height;

                if (size.width > maxSize || size.height > maxSize) {
                  const ratio = Math.min(maxSize / size.width, maxSize / size.height);
                  newWidth = Math.round(size.width * ratio);
                  newHeight = Math.round(size.height * ratio);
                }

                // 调整大小并转换为 JPEG 格式（质量 80）
                const resizedImage = image.resize({
                  width: newWidth,
                  height: newHeight,
                  quality: 'good'
                });
                coverImageBuffer = resizedImage.toJPEG(80);

                const compressedSizeMB = (coverImageBuffer.length / (1024 * 1024)).toFixed(2);
                console.log(`封面图压缩完成，新大小: ${compressedSizeMB} MB`);
              } catch (compressionError) {
                console.error('封面图压缩失败，将使用原图:', compressionError);
                coverImageBuffer = originalCoverBuffer; // 如果压缩失败，则回退使用原始图片
              }
            } else {
              // 如果图片不大于2MB，直接使用原图
              coverImageBuffer = originalCoverBuffer;
            }
          }

          console.log('封面已准备好，将写入元数据');
        }
      }
    } catch (coverError) {
      console.error('下载封面失败:', coverError);
      // 继续处理，不影响音乐下载
    }

    const fileFormat = fileExtension.toLowerCase();
    const artistNames =
      (songInfo?.ar || songInfo?.song?.artists)?.map((a: any) => a.name).join('、') || '未知艺术家';

    // 根据文件类型处理元数据
    if (['.mp3'].includes(fileFormat)) {
      // 对MP3文件使用NodeID3处理ID3标签
      try {
        // 在写入ID3标签前，先移除可能存在的旧标签
        NodeID3.removeTags(finalFilePath);

        const tags = {
          title: songInfo?.name,
          artist: artistNames,
          TPE1: artistNames,
          TPE2: artistNames,
          album: songInfo?.al?.name || songInfo?.song?.album?.name || songInfo?.name || filename,
          APIC: {
            // 专辑封面
            imageBuffer: coverImageBuffer,
            type: {
              id: 3,
              name: 'front cover'
            },
            description: 'Album cover',
            mime: 'image/jpeg'
          },
          USLT: {
            // 歌词
            language: 'chi',
            description: 'Lyrics',
            text: lyricsContent || ''
          },
          trackNumber: songInfo?.no || undefined,
          year: songInfo?.publishTime
            ? new Date(songInfo.publishTime).getFullYear().toString()
            : undefined
        };

        const success = NodeID3.write(tags, finalFilePath);
        if (!success) {
          console.error('Failed to write ID3 tags');
        } else {
          console.log('ID3 tags written successfully');
        }
      } catch (err) {
        console.error('Error writing ID3 tags:', err);
      }
    } else if (['.flac'].includes(fileFormat)) {
      try {
        const tagMap: FlacTagMap = {
          TITLE: songInfo?.name,
          ARTIST: artistNames,
          ALBUM: songInfo?.al?.name || songInfo?.song?.album?.name || songInfo?.name || filename,
          LYRICS: lyricsContent || '',
          TRACKNUMBER: songInfo?.no ? String(songInfo.no) : '',
          DATE: songInfo?.publishTime ? new Date(songInfo.publishTime).getFullYear().toString() : ''
        };

        await writeFlacTags(
          {
            tagMap,
            picture: coverImageBuffer
              ? {
                  buffer: coverImageBuffer,
                  mime: 'image/jpeg'
                }
              : undefined
          },
          finalFilePath
        );
        console.log('FLAC tags written successfully');
      } catch (err) {
        console.error('Error writing FLAC tags:', err);
      }
    }

    // 如果启用了单独保存歌词文件，将歌词保存为 .lrc 文件
    if (lyricsContent && configStore.get('set.downloadSaveLyric')) {
      try {
        const lrcFilePath = finalFilePath.replace(/\.[^.]+$/, '.lrc');
        await fs.promises.writeFile(lrcFilePath, lyricsContent, 'utf-8');
        console.log('歌词文件已保存:', lrcFilePath);
      } catch (lrcError) {
        console.error('保存歌词文件失败:', lrcError);
      }
    }

    // 保存下载信息
    try {
      const songInfos = configStore.get('downloadedSongs', {}) as Record<string, any>;
      const defaultInfo = {
        name: filename,
        ar: [{ name: '本地音乐' }],
        picUrl: ''
      };

      const newSongInfo = {
        id: songInfo?.id || 0,
        source: songInfo?.source,
        name: songInfo?.name || filename,
        filename,
        picUrl: songInfo?.picUrl || songInfo?.al?.picUrl || defaultInfo.picUrl,
        ar: songInfo?.ar || defaultInfo.ar,
        al: songInfo?.al || {
          picUrl: songInfo?.picUrl || defaultInfo.picUrl,
          name: songInfo?.name || filename
        },
        size: stats.size,
        path: finalFilePath,
        downloadTime: Date.now(),
        type: fileExtension.substring(1), // 去掉前面的点号，只保留扩展名
        lyric: lyricData
      };

      // 保存到下载记录
      songInfos[finalFilePath] = newSongInfo;
      configStore.set('downloadedSongs', songInfos);

      // 添加到下载历史
      const history = downloadStore.get('history', []) as any[];
      history.unshift(newSongInfo);
      downloadStore.set('history', history);

      // 避免重复发送通知
      const notificationId = `download-${finalFilePath}`;
      if (!sentNotifications.has(notificationId)) {
        sentNotifications.set(notificationId, true);

        // 发送桌面通知
        try {
          const artistNames =
            (songInfo?.ar || songInfo?.song?.artists)?.map((a: any) => a.name).join('、') ||
            '未知艺术家';
          const notification = new Notification({
            title: '下载完成',
            body: `${songInfo?.name || filename} - ${artistNames}`,
            silent: false
          });

          notification.on('click', () => {
            shell.showItemInFolder(finalFilePath);
          });

          notification.show();

          // 60秒后清理通知记录，释放内存
          setTimeout(() => {
            sentNotifications.delete(notificationId);
          }, 60000);
        } catch (notifyError) {
          console.error('发送通知失败:', notifyError);
        }
      }

      // 发送下载完成事件，确保只发送一次
      reply('music-download-complete', {
        success: true,
        path: finalFilePath,
        filename,
        size: stats.size,
        songInfo: newSongInfo
      });
    } catch (error) {
      console.error('Error saving download info:', error);
      throw new Error('保存下载信息失败');
    }
  } catch (error: any) {
    console.error('Download error:', error);

    // 清理未完成的下载
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath);
      } catch (e) {
        console.error('Failed to delete temporary file:', e);
      }
    }

    // 清理未完成的最终文件
    if (finalFilePath && fs.existsSync(finalFilePath)) {
      try {
        fs.unlinkSync(finalFilePath);
      } catch (e) {
        console.error('Failed to delete incomplete download:', e);
      }
    }

    reply('music-download-complete', {
      success: false,
      error: error.message || '下载失败',
      filename
    });
  }
}

// 辅助函数 - 解析歌词文本成时间戳和内容的映射
function parseLyrics(lyricsText: string): Map<string, string> {
  const lyricMap = new Map<string, string>();
  const lines = lyricsText.split('\n');

  for (const line of lines) {
    // 匹配时间标签，形如 [00:00.000]
    const timeTagMatches = line.match(/\[\d{2}:\d{2}(\.\d{1,3})?\]/g);
    if (!timeTagMatches) continue;

    // 提取歌词内容（去除时间标签）
    const content = line.replace(/\[\d{2}:\d{2}(\.\d{1,3})?\]/g, '').trim();
    if (!content) continue;

    // 将每个时间标签与歌词内容关联
    for (const timeTag of timeTagMatches) {
      lyricMap.set(timeTag, content);
    }
  }

  return lyricMap;
}

// 辅助函数 - 合并原文歌词和翻译歌词
function mergeLyrics(
  originalLyrics: Map<string, string>,
  translatedLyrics: Map<string, string>
): string {
  const mergedLines: string[] = [];

  // 对每个时间戳，组合原始歌词和翻译
  for (const [timeTag, originalContent] of originalLyrics.entries()) {
    const translatedContent = translatedLyrics.get(timeTag);

    // 添加原始歌词行
    mergedLines.push(`${timeTag}${originalContent}`);

    // 如果有翻译，添加翻译行（时间戳相同，这样可以和原歌词同步显示）
    if (translatedContent) {
      mergedLines.push(`${timeTag}${translatedContent}`);
    }
  }

  // 按时间顺序排序
  mergedLines.sort((a, b) => {
    const timeA = a.match(/\[\d{2}:\d{2}(\.\d{1,3})?\]/)?.[0] || '';
    const timeB = b.match(/\[\d{2}:\d{2}(\.\d{1,3})?\]/)?.[0] || '';
    return timeA.localeCompare(timeB);
  });

  return mergedLines.join('\n');
}
