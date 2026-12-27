import { cloneDeep } from 'lodash';

import { getMusicLrc, getMusicUrl, getParsingMusicUrl } from '@/api/music';
import { getExternalLyric } from '@/api/search';
import { musicDB } from '@/hooks/musicDB';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import { VERIFIED_PLAYBACK_URL_TTL_MS } from '@/services/playbackSourceCoordinator';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import type { ILyric, ILyricText, IWordData, SongResult } from '@/types/music';
import { getImgUrl, isElectron, isRealAndroid } from '@/utils';
import { isRestrictedAudioPreview } from '@/utils/audioPreview';
import { decodeExternalTrackId, isExternalSong, isExternalTrackId } from '@/utils/externalTrack';
import { getImageLinearBackground } from '@/utils/linearColor';
import {
  alignLyricTranslations,
  type LyricCandidateInput,
  selectBestLyric
} from '@/utils/lyricQuality';
import { notifyPlaybackBufferingRetry } from '@/utils/playbackFeedback';
import { buildPlaybackMeta, inferPlaybackMetaFromUrl } from '@/utils/playbackMeta';
import {
  fetchSelfHostedLyric,
  isSelfHostedSong,
  refreshSelfHostedTrackUrls
} from '@/utils/selfHostedLibrary';
import { parseTtmlLyrics } from '@/utils/ttmlParser';
import { parseLyrics as parseYrcLyrics } from '@/utils/yrcParser';

const isOfflineNow = (): boolean => {
  try {
    return useOfflineAvailabilityStore().isOffline;
  } catch {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }
};

type DiskCacheResolveResult = {
  url?: string;
  cached?: boolean;
  queued?: boolean;
};

const getSongArtistText = (songData: SongResult): string => {
  if (songData?.ar?.length) {
    return songData.ar.map((artist) => artist.name).join(' / ');
  }

  if (songData?.song?.artists?.length) {
    return songData.song.artists.map((artist) => artist.name).join(' / ');
  }

  return '';
};

const resolveCachedPlaybackUrl = async (
  url: string | null | undefined,
  songData: SongResult
): Promise<string | null | undefined> => {
  if (!url || !isElectron || !/^https?:\/\//i.test(url)) {
    return url;
  }

  try {
    const result = (await window.electron.ipcRenderer.invoke('resolve-cached-music-url', {
      songId: songData.id,
      expectedDurationMs: songData.isPodcast ? 0 : Number(songData.dt || songData.duration || songData.song?.duration || 0),
      source: songData.source,
      url,
      title: songData.name,
      artist: getSongArtistText(songData)
    })) as DiskCacheResolveResult;

    if (result?.url) {
      if (result.cached) {
        songData.playbackMeta = inferPlaybackMetaFromUrl(result.url, {
          fromDiskCache: true,
          existing: songData.playbackMeta
        });
      }
      return result.url;
    }
  } catch (error) {
    console.warn('解析缓存播放地址失败，回退到在线地址:', error);
  }

  return url;
};

/**
 * 获取歌曲播放URL（独立函数）
 */
export const getSongUrl = async (
  id: string | number,
  songData: SongResult,
  isDownloaded: boolean = false,
  requestId?: string
) => {
  const numericId = typeof id === 'string' ? parseInt(id, 10) : id;

  // 动态导入 settingsStore
  const { useSettingsStore } = await import('@/store/modules/settings');
  const settingsStore = useSettingsStore();

  const applyParsedMeta = (parsedData: any, fallbackFrom?: string) => {
    if (!parsedData?.url) return;
    songData.playbackMeta = buildPlaybackMeta({
      url: parsedData.url,
      br: parsedData.br,
      type: parsedData.type,
      encodeType: parsedData.encodeType,
      level: parsedData.level,
      quality: parsedData.quality || settingsStore.setData.musicQuality,
      strategy: parsedData._strategy,
      rawSource: parsedData.source || parsedData.platform || parsedData._strategy || 'unblock',
      platform: parsedData.platform,
      fallbackFrom
    });
  };

  if (songData.isPodcast && !songData.playMusicUrl) {
    const { data } = await getMusicUrl(numericId, isDownloaded);
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      throw new Error('Request cancelled');
    }
    const episode = data?.data?.[0];
    if (!episode?.url || episode.freeTrialInfo != null) return null;
    applyParsedMeta({ ...episode, source: 'official' });
    return isDownloaded ? episode : resolveCachedPlaybackUrl(episode.url, songData);
  }

  try {
    // 在开始处理前验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    if (songData.playMusicUrl) {
      if (!songData.playbackMeta) {
        songData.playbackMeta = inferPlaybackMetaFromUrl(songData.playMusicUrl, {
          isDownloaded: Boolean(songData.isDownloadedTrack),
          fallbackQuality: settingsStore.setData.musicQuality || 'higher'
        });
      }
      if (isDownloaded) return songData.playMusicUrl;
      return await resolveCachedPlaybackUrl(songData.playMusicUrl, songData);
    }

    // 自托管曲库曲目：实时用当前回环服务端口与会话 token 重建直连流地址，绝不回退到网易云/多源解析
    const idStr = String(id || '');
    if (isSelfHostedSong(songData) || idStr.startsWith('sh_')) {
      const refreshed = refreshSelfHostedTrackUrls(songData);
      if (refreshed.playMusicUrl) {
        songData.playMusicUrl = refreshed.playMusicUrl;
        songData.picUrl = refreshed.picUrl;
        if (refreshed.al) songData.al = refreshed.al;
        if (!songData.playbackMeta) {
          songData.playbackMeta = inferPlaybackMetaFromUrl(refreshed.playMusicUrl, {
            isDownloaded: Boolean(songData.isDownloadedTrack),
            fallbackQuality: settingsStore.setData.musicQuality || 'higher'
          });
        }
        return refreshed.playMusicUrl;
      }
      return null;
    }

    // 已绑定/来自 B 站的音频直接走 B 站音频源解析（附带安全托管的 B 站凭据）
    const isBiliTrack =
      songData.source === 'bilibili' ||
      Boolean((songData as any)?.bvid) ||
      /^BV[0-9A-Za-z]+/.test(idStr);
    if (isBiliTrack) {
      const bvid =
        String((songData as any)?.bvid || '').trim() ||
        (idStr.includes('--') ? idStr.split('--')[0] : idStr);
      const cidRaw =
        (songData as any)?.cid ||
        (songData as any)?.bilibiliData?.cid ||
        (idStr.includes('--') ? idStr.split('--')[2] || idStr.split('--')[1] : '');
      if (bvid) {
        const [{ resolveBilibiliAudioUrl }, { usePlatformAccountsStore }] = await Promise.all([
          import('@/api/platformBind'),
          import('@/store/modules/platformAccounts')
        ]);
        const platformAccountsStore = usePlatformAccountsStore();
        const biliRes = await resolveBilibiliAudioUrl({
          bvid,
          cid: cidRaw ? Number(cidRaw) : undefined,
          cookie: platformAccountsStore.getBilibiliCookie()
        });
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          throw new Error('Request cancelled');
        }
        const resolved = biliRes?.data?.data;
        if (resolved?.url) {
          songData.playbackMeta = buildPlaybackMeta({
            url: resolved.url,
            br: resolved.br || 192000,
            quality: 'higher',
            strategy: 'bilibili',
            rawSource: 'bilibili',
            platform: 'bilibili'
          });
          if (isDownloaded) return resolved as any;
          return resolved.url;
        }
      }
      throw new Error('未能解析该 B 站音频播放地址');
    }

    // 来自全网曲库或 QQ 绑定歌单的扩展曲目：直接走多源解析（绝不向网易云请求 /song/url/v1）
    if (isExternalSong(songData) || isExternalTrackId(id)) {
      const res = await getParsingMusicUrl(String(id), cloneDeep(songData));
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        throw new Error('Request cancelled');
      }
      if (res?.data?.data?.url) {
        applyParsedMeta(res.data.data, 'external');
        if (isDownloaded) return res.data.data as any;
        return await resolveCachedPlaybackUrl(res.data.data.url, songData);
      }
      return null;
    }

    // ==================== 自定义API最优先 ====================
    const globalSources = settingsStore.setData.enabledMusicSources || [];
    const useCustomApiGlobally = globalSources.includes('custom');

    const songConfig = SongSourceConfigManager.getConfig(id);
    const useCustomApiForSong = songConfig?.sources.includes('custom' as any) ?? false;

    // 如果全局或歌曲专属设置中启用了自定义API，则最优先尝试
    if ((useCustomApiGlobally || useCustomApiForSong) && settingsStore.setData.customApiPlugin) {
      console.log(`优先级 1: 尝试使用自定义API解析歌曲 ${id}...`);
      try {
        const { parseFromCustomApi } = await import('@/api/parseFromCustomApi');
        const customResult = await parseFromCustomApi(
          numericId,
          cloneDeep(songData),
          settingsStore.setData.musicQuality || 'higher'
        );

        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 自定义API解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }

        if (
          customResult &&
          customResult.data &&
          customResult.data.data &&
          customResult.data.data.url
        ) {
          console.log('自定义API解析成功！');
          applyParsedMeta({ ...customResult.data.data, _strategy: 'custom', source: 'custom' });
          if (isDownloaded) return customResult.data.data as any;
          return await resolveCachedPlaybackUrl(customResult.data.data.url, songData);
        } else {
          console.log('自定义API解析失败，将使用默认降级流程...');
          notifyPlaybackBufferingRetry(songData?.name, { isOffline: isOfflineNow() });
        }
      } catch (error) {
        console.error('调用自定义API时发生错误:', error);
        if ((error as Error).message === 'Request cancelled') {
          throw error;
        }
        notifyPlaybackBufferingRetry(songData?.name, { isOffline: isOfflineNow() });
      }
    }

    // 如果有自定义音源设置，直接使用getParsingMusicUrl获取URL
    if (songConfig) {
      try {
        console.log(`使用自定义音源解析歌曲 ID: ${id}`);
        const res = await getParsingMusicUrl(numericId, cloneDeep(songData));
        console.log('res', res);

        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 自定义音源解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }

        if (res && res.data && res.data.data && res.data.data.url) {
          applyParsedMeta(res.data.data);
          if (isDownloaded) return res.data.data as any;
          return await resolveCachedPlaybackUrl(res.data.data.url, songData);
        }
        console.warn('自定义音源解析失败，使用默认音源');
      } catch (error) {
        console.error('error', error);
        if ((error as Error).message === 'Request cancelled') {
          throw error;
        }
        console.error('自定义音源解析出错:', error);
      }
    }

    // 正常获取URL流程
    const expectedDurationMs = Number(songData.dt || songData.duration || songData.song?.duration || 0);
    const { data } = await getMusicUrl(numericId, isDownloaded, expectedDurationMs);

    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 获取官方URL后请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    if (data && data.data && data.data[0]) {
      const songDetail = data.data[0];
      const hasNoUrl = !songDetail.url;
      const isTrial = isRestrictedAudioPreview(songDetail, expectedDurationMs);

      if (hasNoUrl || isTrial) {
        console.log(`官方URL无效 (无URL: ${hasNoUrl}, 试听: ${isTrial})，进入内置备用解析...`);
        const res = await getParsingMusicUrl(numericId, cloneDeep(songData));
        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 备用解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }
        if (res?.data?.data?.url) {
          applyParsedMeta(res.data.data, 'official');
        }
        if (isDownloaded) return res?.data?.data as any;
        const parsedUrl = res?.data?.data?.url || null;
        return await resolveCachedPlaybackUrl(parsedUrl, songData);
      }

      console.log('官方API解析成功！');
      songData.playbackMeta = buildPlaybackMeta({
        url: songDetail.url,
        br: songDetail.br,
        type: songDetail.type,
        encodeType: songDetail.encodeType,
        level: songDetail.level || settingsStore.setData.musicQuality,
        rawSource: 'official'
      });
      if (isDownloaded) return songDetail as any;
      return await resolveCachedPlaybackUrl(songDetail.url, songData);
    }

    console.log('官方API返回数据结构异常，进入内置备用解析...');
    const res = await getParsingMusicUrl(numericId, cloneDeep(songData));
    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 备用解析后请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }
    if (res?.data?.data?.url) {
      applyParsedMeta(res.data.data, 'official');
    }
    if (isDownloaded) return res?.data?.data as any;
    const parsedUrl = res?.data?.data?.url || null;
    return await resolveCachedPlaybackUrl(parsedUrl, songData);
  } catch (error) {
    if ((error as Error).message === 'Request cancelled') {
      throw error;
    }
    console.error('官方API请求失败，进入内置备用解析流程:', error);
    const res = await getParsingMusicUrl(numericId, cloneDeep(songData));
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      throw new Error('Request cancelled');
    }
    if (res?.data?.data?.url) {
      applyParsedMeta(res.data.data, 'official');
    }
    if (isDownloaded) return res?.data?.data as any;
    const parsedUrl = res?.data?.data?.url || null;
    return await resolveCachedPlaybackUrl(parsedUrl, songData);
  }
};

/**
 * useSongUrl hook（兼容旧代码）
 */
export const useSongUrl = () => {
  return { getSongUrl };
};

/**
 * 使用新的yrcParser解析歌词（独立函数）
 */
const parseLyrics = (lyricsString: string): { lyrics: ILyricText[]; times: number[] } => {
  if (!lyricsString || typeof lyricsString !== 'string') {
    return { lyrics: [], times: [] };
  }

  try {
    const parseResult = parseYrcLyrics(lyricsString);

    if (!parseResult.success) {
      console.error('歌词解析失败:', parseResult.error.message);
      return { lyrics: [], times: [] };
    }

    const { lyrics: parsedLyrics } = parseResult.data;
    const lyrics: ILyricText[] = [];
    const times: number[] = [];

    for (const line of parsedLyrics) {
      // 检查是否有逐字歌词
      const hasWords = line.words && line.words.length > 0;

      lyrics.push({
        text: line.fullText,
        trText: '', // 翻译文本稍后处理
        words: hasWords ? (line.words as IWordData[]) : undefined,
        hasWordByWord: hasWords,
        startTime: line.startTime,
        duration: line.duration
      });

      // 时间数组使用秒为单位（与原有逻辑保持一致）
      times.push(line.startTime / 1000);
    }

    return { lyrics, times };
  } catch (error) {
    console.error('解析歌词时发生错误:', error);
    return { lyrics: [], times: [] };
  }
};

/**
 * 加载歌词（独立函数）
 */
export const loadLrc = async (id: string | number, songData?: SongResult): Promise<ILyric> => {
  try {
    const idStr = String(id || '');
    const numericId = typeof id === 'string' ? parseInt(id, 10) : id;
    const isExtTrack = isExternalSong(songData) || isExternalTrackId(idStr);
    const isSelfHosted = isSelfHostedSong(songData) || idStr.startsWith('sh_');
    let lyricData: any;

    if (isSelfHosted) {
      const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
      const cacheKey = `sh_lrc_${idStr}`;
      try {
        const cached = await musicDB.getData('music_lyric', cacheKey as any);
        if (cached?.createTime && Date.now() - cached.createTime < TEN_DAYS_MS) {
          lyricData = cached.data;
        }
      } catch {
        // ignore cache read errors
      }
      if (!lyricData) {
        const artistRaw = songData ? getSongArtistText(songData).replace(/\s*\/\s*/g, ' ').trim() : '';
        const cleanArtist =
          artistRaw === 'Navidrome' || artistRaw === 'WebDAV' || artistRaw === '未知歌手'
            ? ''
            : artistRaw;
        try {
          const resp = await fetchSelfHostedLyric({
            serverId: songData?.selfHostedTrack?.serverId,
            itemId: songData?.selfHostedTrack?.itemId,
            title: songData?.name || '',
            artist: cleanArtist
          });
          lyricData = resp ?? {};
          if (lyricData?.lrc?.lyric) {
            try {
              await musicDB.saveData('music_lyric', {
                id: cacheKey,
                data: lyricData,
                createTime: Date.now()
              });
            } catch {
              // ignore cache write errors
            }
          }
        } catch {
          lyricData = {};
        }
      }
    } else if (isExtTrack) {
      const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
      const cacheKey = idStr;
      try {
        const cached = await musicDB.getData('music_lyric', cacheKey as any);
        if (cached?.createTime && Date.now() - cached.createTime < TEN_DAYS_MS) {
          lyricData = cached.data;
        }
      } catch {
        // ignore cache read errors
      }
      if (!lyricData) {
        const decoded = decodeExternalTrackId(idStr);
        const provider = songData?.externalTrack?.provider || decoded?.provider || 'joox';
        const lyricTrackId =
          songData?.externalTrack?.lyricId ||
          songData?.externalTrack?.trackId ||
          decoded?.rawId ||
          '';
        const artist = songData ? getSongArtistText(songData).replace(/\s*\/\s*/g, ' ').trim() : '';
        const resp = await getExternalLyric({
          provider,
          id: lyricTrackId,
          name: songData?.name || '',
          artist
        });
        lyricData = resp?.data ?? {};
        if (lyricData?.lrc?.lyric) {
          try {
            await musicDB.saveData('music_lyric', {
              id: cacheKey,
              data: lyricData,
              createTime: Date.now()
            });
          } catch {
            // ignore cache write errors
          }
        }
      }
    } else {
      if (!/^\d+$/.test(idStr) || !Number.isFinite(numericId) || numericId <= 0 || idStr.startsWith('BV')) {
        return {
          lrcTimeArray: [],
          lrcArray: [],
          hasWordByWord: false
        };
      }

      if (isElectron) {
        try {
          lyricData = await window.electron.ipcRenderer.invoke('get-cached-lyric', numericId);
        } catch (error) {
          console.warn('读取磁盘歌词缓存失败:', error);
        }
      }

      if (!lyricData) {
        const { data } = await getMusicLrc(numericId);
        lyricData = data;

        if (isElectron && lyricData) {
          void window.electron.ipcRenderer
            .invoke('cache-lyric', numericId, lyricData)
            .catch((error) => console.warn('写入磁盘歌词缓存失败:', error));
        }
      }
    }

    const data = lyricData ?? {};
    const songDurationMs = Number(
      songData?.dt || songData?.duration || songData?.song?.duration || 0
    );
    const candidates: LyricCandidateInput[] = [];
    const rawTtml =
      typeof data?.ttml === 'string'
        ? data.ttml
        : typeof data?.ttml?.lyric === 'string'
          ? data.ttml.lyric
          : '';
    if (rawTtml) {
      candidates.push({ format: 'ttml', raw: rawTtml });
    }
    if (data?.yrc?.lyric) {
      candidates.push({ format: 'yrc', raw: data.yrc.lyric });
    }
    if (data?.lrc?.lyric) {
      candidates.push({ format: 'lrc', raw: data.lrc.lyric });
    }

    const existingLyric =
      songData?.lyric && typeof songData.lyric === 'object' ? songData.lyric : undefined;
    const selected = selectBestLyric(candidates, {
      songDurationMs,
      existingLyric
    });
    const alignedLyrics = alignLyricTranslations(
      selected.lyric.lrcArray,
      selected.lyric.lrcTimeArray,
      data?.tlyric?.lyric
    );

    return {
      lrcTimeArray: selected.lyric.lrcTimeArray,
      lrcArray: alignedLyrics,
      hasWordByWord: Boolean(selected.lyric.hasWordByWord)
    };
  } catch (err) {
    console.error('Error loading lyrics:', err);
    return {
      lrcTimeArray: [],
      lrcArray: [],
      hasWordByWord: false
    };
  }
};

/**
 * useLyrics hook（兼容旧代码）
 */
export const useLyrics = () => {
  return { loadLrc, parseLyrics, parseTtmlLyrics, selectBestLyric, alignLyricTranslations };
};

/**
 * 获取歌曲详情
 */
export const useSongDetail = () => {
  const { getSongUrl } = useSongUrl();

  const getSongDetail = async (playMusic: SongResult, requestId?: string) => {
    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongDetail] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    const hadInitialUrl = Boolean(playMusic.playMusicUrl && String(playMusic.playMusicUrl).trim());
    const isTemporaryDowngradeWithUrl = Boolean(playMusic.temporaryDowngrade && hadInitialUrl);
    const preserveShortExpiry = Boolean(playMusic.temporaryDowngrade);
    const preserveExistingFutureExpiry =
      hadInitialUrl &&
      typeof playMusic.expiredAt === 'number' &&
      playMusic.expiredAt > Date.now();

    if (playMusic.expiredAt && playMusic.expiredAt < Date.now()) {
      // 本地音乐（local:// 协议）与自托管私有曲库不会过期；临时弱网降档回滚沿用 expiredAt=1 也不得提前清掉本次流
      if (
        !playMusic.playMusicUrl?.startsWith('local://') &&
        playMusic.source !== 'selfhosted' &&
        !isTemporaryDowngradeWithUrl
      ) {
        console.info(`歌曲已过期，重新获取: ${playMusic.name}`);
        playMusic.playMusicUrl = undefined;
      }
    }

    try {
      let discardPartialAudioCache = false;
      const skipPartialCacheDiscard =
        Boolean(playMusic.manualSourceNoCache) ||
        Boolean(playMusic.temporaryDowngrade) ||
        playMusic.source === 'selfhosted' ||
        Boolean(playMusic.playMusicUrl?.startsWith('local:'));
      if (!isOfflineNow() && window.AlgerAndroid?.hasPartialAudioCache && !skipPartialCacheDiscard) {
        const { useSettingsStore } = await import('@/store/modules/settings');
        const quality = useSettingsStore().setData.musicQuality || 'higher';
        if (window.AlgerAndroid.hasPartialAudioCache(String(playMusic.id), quality)) {
          discardPartialAudioCache = true;
          playMusic.playMusicUrl = undefined;
        }
      }
      const urlPromise = playMusic.playMusicUrl
        ? Promise.resolve(playMusic.playMusicUrl)
        : getSongUrl(playMusic.id, playMusic, false, requestId);
      const isDownloadedFastStart =
        Boolean(requestId && playMusic.isDownloadedTrack) &&
        (isElectron || (isRealAndroid && Boolean(playMusic.playMusicUrl?.startsWith('local:///'))));
      const colorPromise =
        isDownloadedFastStart ||
        (playMusic.backgroundColor && playMusic.primaryColor)
          ? Promise.resolve({
              backgroundColor: playMusic.backgroundColor,
              primaryColor: playMusic.primaryColor
            })
          : getImageLinearBackground(getImgUrl(playMusic?.picUrl, '30y30'));

      const [playMusicUrl, { backgroundColor, primaryColor }] = await Promise.all([
        urlPromise,
        colorPromise
      ]);

      // 验证请求
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[getSongDetail] 详情解析后请求已失效: ${requestId}`);
        throw new Error('Request cancelled');
      }

      playMusic.createdAt = Date.now();
      // 短 TTL 过期窗口（4 分钟），防止签名播放地址过期后复用失败；
      // 临时降档 / expiredAt=1 不得持久化为 4 分钟；已有效且未过期的签名地址不盲目续期
      if (preserveShortExpiry) {
        playMusic.expiredAt = 1;
      } else if (!preserveExistingFutureExpiry || !hadInitialUrl) {
        playMusic.expiredAt = playMusic.createdAt + VERIFIED_PLAYBACK_URL_TTL_MS;
      }

      return { ...playMusic, playMusicUrl, discardPartialAudioCache, backgroundColor, primaryColor } as SongResult;
    } catch (error) {
      if ((error as Error).message === 'Request cancelled') {
        throw error;
      }
      console.error('获取音频URL失败:', error);
      if (!requestId || playbackRequestManager.isRequestValid(requestId)) {
        playMusic.playLoading = false;
      }
      throw error;
    }
  };

  return { getSongDetail };
};
