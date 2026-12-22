/**
 * 落雪音乐 (LX Music) 音源解析策略
 *
 * 实现 MusicSourceStrategy 接口，作为落雪音源的解析入口
 */

import {
  assertSafeLxRequestUrl,
  getLxMusicRunner,
  initLxMusicRunner,
  LxMusicSourceRunner,
  resolveSafeLxAudioUrl
} from '@/services/LxMusicSourceRunner';
import { useSettingsStore } from '@/store';
import type { LxMusicInfo, LxQuality, LxSourceKey } from '@/types/lxMusic';
import { LX_SOURCE_NAMES, QUALITY_TO_LX } from '@/types/lxMusic';
import type { SongResult } from '@/types/music';

import type { MusicParseResult } from './musicParser';
import { CacheManager } from './musicParser';

/**
 * 解析可能是 API 端点的 URL，获取真实音频 URL
 * 一些音源脚本返回的是 API 端点，需要额外请求才能获取真实音频 URL
 */
const resolveAudioUrl = async (url: string): Promise<string> => {
  return resolveSafeLxAudioUrl(url);
};

/**
 * 将 SongResult 转换为 LxMusicInfo 格式
 */
const convertToLxMusicInfo = (songResult: SongResult): LxMusicInfo => {
  const artistName =
    songResult.ar && songResult.ar.length > 0
      ? songResult.ar.map((a) => a.name).join('、')
      : songResult.artists && songResult.artists.length > 0
        ? songResult.artists.map((a) => a.name).join('、')
        : '';

  const albumName = songResult.al?.name || (songResult.album as any)?.name || '';

  const albumId = songResult.al?.id || (songResult.album as any)?.id || '';

  // 计算时长（秒转分钟:秒格式）
  const duration = songResult.dt || songResult.duration || 0;
  const minutes = Math.floor(duration / 60000);
  const seconds = Math.floor((duration % 60000) / 1000);
  const interval = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;

  return {
    songmid: songResult.id,
    name: songResult.name,
    singer: artistName,
    album: albumName,
    albumId,
    source: 'wy',
    interval,
    img: songResult.picUrl || songResult.al?.picUrl || ''
  };
};

/**
 * 获取最佳匹配的落雪音源
 */
const getBestMatchingSource = (
  availableSources: LxSourceKey[],
  _songSource?: string
): LxSourceKey | null => {
  const priority: LxSourceKey[] = ['wy', 'kw', 'mg', 'kg', 'tx'];

  for (const source of priority) {
    if (availableSources.includes(source)) {
      return source;
    }
  }

  return availableSources[0] || null;
};

const redactLxLogUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '[redacted-url]';
  } catch {
    return '[redacted-url]';
  }
};

/**
 * 落雪音乐解析策略
 */
export class LxMusicStrategy {
  name = 'lxMusic';
  priority = 0; // 最高优先级

  /**
   * 检查是否可以处理
   */
  canHandle(sources: string[], settingsStore?: any, options?: { scriptId?: string }): boolean {
    // 检查是否启用了落雪音源
    if (!sources.includes('lxMusic')) {
      return false;
    }

    // 检查是否有激活或指定的音源
    const targetLxApiId = options?.scriptId?.trim() || settingsStore?.setData?.activeLxMusicApiId;
    if (!targetLxApiId) {
      return false;
    }

    // 检查音源列表中是否存在该 ID 且未因异常被自动停用
    const lxMusicScripts = settingsStore?.setData?.lxMusicScripts || [];
    const activeScript = lxMusicScripts.find((script: any) => script.id === targetLxApiId);

    return Boolean(activeScript && activeScript.script && activeScript.enabled !== false);
  }

  /**
   * 解析音乐 URL
   */
  async parse(
    id: number | string,
    data: SongResult,
    quality?: string,
    _sources?: string[],
    options?: { scriptId?: string; bypassFailedCache?: boolean }
  ): Promise<MusicParseResult | null> {
    const bypassFailedCache = Boolean(options?.bypassFailedCache);
    // 检查失败缓存
    if (!bypassFailedCache && CacheManager.isInFailedCache(id, this.name)) {
      return null;
    }

    const recordFailure = () => {
      if (!bypassFailedCache) {
        CacheManager.addFailedCache(id, this.name);
      }
    };

    let ephemeralRunner: LxMusicSourceRunner | null = null;
    try {
      const settingsStore = useSettingsStore();

      // 优先使用显式指定的脚本 ID（单曲手动切源时绝不修改全局 activeLxMusicApiId）
      const activeLxApiId = settingsStore.setData?.activeLxMusicApiId;
      const requestedScriptId = options?.scriptId?.trim() || '';
      const targetScriptId = requestedScriptId || activeLxApiId;
      if (!targetScriptId) {
        console.log('[LxMusicStrategy] 未选择激活的落雪音源');
        return null;
      }

      // 从音源列表中获取目标脚本
      const lxMusicScripts = settingsStore.setData?.lxMusicScripts || [];
      const activeScript = lxMusicScripts.find((script: any) => script.id === targetScriptId);

      if (!activeScript || !activeScript.script || activeScript.enabled === false) {
        console.log('[LxMusicStrategy] 未找到可用或未停用的激活落雪音源脚本');
        return null;
      }

      console.log(
        `[LxMusicStrategy] 使用音源脚本: ${activeScript.name} (ID: ${activeScript.id})`
      );

      // 与全局激活脚本一致时复用全局 runner；指定其他脚本时使用临时隔离 runner，不破坏全局 runner
      let runner: LxMusicSourceRunner;
      if (targetScriptId === activeLxApiId) {
        const existing = getLxMusicRunner();
        if (existing && existing.isInitialized()) {
          runner = existing;
        } else {
          console.log('[LxMusicStrategy] 初始化落雪音源执行器...');
          runner = await initLxMusicRunner(activeScript.script, {
            scriptId: activeScript.id,
            scriptName: activeScript.name
          });
        }
      } else {
        ephemeralRunner = new LxMusicSourceRunner(activeScript.script, undefined, {
          scriptId: activeScript.id,
          scriptName: activeScript.name
        });
        await ephemeralRunner.initialize();
        runner = ephemeralRunner;
      }

      // 获取可用音源
      const sources = runner.getSources();
      const availableSourceKeys = Object.keys(sources) as LxSourceKey[];

      if (availableSourceKeys.length === 0) {
        console.log('[LxMusicStrategy] 没有可用的落雪音源');
        recordFailure();
        return null;
      }

      // 选择最佳音源
      const bestSource = getBestMatchingSource(availableSourceKeys);
      if (!bestSource) {
        console.log('[LxMusicStrategy] 无法找到匹配的音源');
        recordFailure();
        return null;
      }

      console.log(`[LxMusicStrategy] 使用音源: ${LX_SOURCE_NAMES[bestSource]} (${bestSource})`);

      // 转换歌曲信息
      const lxMusicInfo = convertToLxMusicInfo(data);

      // 转换音质
      const lxQuality: LxQuality = QUALITY_TO_LX[quality || 'higher'] || '320k';

      // 获取音乐 URL
      const rawUrl = await runner.getMusicUrl(bestSource, lxMusicInfo, lxQuality);

      if (!rawUrl) {
        console.log('[LxMusicStrategy] 获取 URL 失败');
        recordFailure();
        return null;
      }

      // 校验脚本返回 URL 并解析可能是 API 端点的链接，最后再做安全核验与 https 升级
      const safeRawUrl = assertSafeLxRequestUrl(rawUrl);
      console.log('[LxMusicStrategy] 脚本返回 URL:', redactLxLogUrl(safeRawUrl));

      const rawResolvedUrl = await resolveAudioUrl(safeRawUrl);
      const upgradedUrl = rawResolvedUrl
        ? rawResolvedUrl.replace(/^http:\/\/([^/]*\.126\.net\/)/i, 'https://$1')
        : rawResolvedUrl;
      const resolvedUrl = upgradedUrl ? assertSafeLxRequestUrl(upgradedUrl) : '';

      if (!resolvedUrl) {
        console.log('[LxMusicStrategy] URL 解析失败');
        recordFailure();
        return null;
      }

      console.log('[LxMusicStrategy] 最终音频 URL:', redactLxLogUrl(resolvedUrl));

      return {
        data: {
          code: 200,
          message: 'success',
          data: {
            url: resolvedUrl,
            source: `lx-${bestSource}`,
            quality: lxQuality
          }
        }
      };
    } catch (error) {
      console.error('[LxMusicStrategy] 解析失败:', error instanceof Error ? error.message : error);
      recordFailure();
      return null;
    } finally {
      if (ephemeralRunner) {
        try {
          ephemeralRunner.dispose();
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }
}
