import { isElectron } from '@/utils';
import request, { resolveBaseURL } from '@/utils/request';
import { createCatalogResponseCache, type CatalogPages } from '@/utils/catalogSearchState';

interface IParams {
  keywords: string;
  type: number;
  limit?: number;
  offset?: number;
}
// 搜索内容
export const getSearch = (params: IParams) => {
  return request.get<any>('/cloudsearch', {
    params
  });
};

export interface IExternalSearchParams {
  keywords: string;
  page?: number;
  limit?: number;
  qqCookie?: string;
  providerPages?: CatalogPages | null;
}

/**
 * 全网曲库搜索（通过后端 /search/external 路由，支持可选 POST qqCookie）
 */
const catalogCache = createCatalogResponseCache<Awaited<ReturnType<typeof request.get<any>>>>();
let cachedQqSession: string | undefined;
let catalogSessionGeneration = 0;

export const searchExternalMusic = async (params: IExternalSearchParams) => {
  if (params.qqCookie !== cachedQqSession) {
    cachedQqSession = params.qqCookie;
    catalogSessionGeneration++;
  }
  const query = {
    keywords: params.keywords.trim(),
    page: params.page ?? 1,
    limit: params.limit ?? 30,
    ...(params.providerPages ? { providerPages: JSON.stringify(params.providerPages) } : {})
  };
  const key = JSON.stringify([resolveBaseURL(), catalogSessionGeneration, query]);
  const cached = catalogCache.get(key);
  if (cached) return cached;
  let response;
  if (!params.qqCookie) {
    response = await request.get<any>('/search/external', {
      params: {
        ...query,
        noLogin: true,
        noCookie: true
      },
      noRetry: true,
      timeout: 20000
    } as any);
  } else {
    response = await request.post<any>('/search/external', { ...query, qqCookie: params.qqCookie }, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      params: { noLogin: true, noCookie: true },
      noRetry: true,
      timeout: 20000
    } as any);
  }
  if (response.data?.code === 200) catalogCache.save(key, response, response.data.result?.providers);
  return response;
};

/**
 * 获取外部曲库（全网曲库）歌词
 */
export const getExternalLyric = (params: {
  provider?: string;
  id?: string;
  name?: string;
  artist?: string;
}) => {
  return request.get<any>('/external/lyric', {
    params: {
      provider: params.provider || 'joox',
      id: params.id || '',
      name: params.name || '',
      artist: params.artist || '',
      noLogin: true,
      noCookie: true
    },
    noRetry: true,
    timeout: 10000
  } as any);
};

/**
 * 搜索建议接口返回的数据结构
 */
interface Suggestion {
  keyword: string;
}

interface KugouSuggestionResponse {
  data: Suggestion[];
}

// 搜索建议返回的数据结构（部分字段）
interface NeteaseSuggestResult {
  result?: {
    songs?: Array<{ name: string }>;
    artists?: Array<{ name: string }>;
    albums?: Array<{ name: string }>;
  };
  code?: number;
}

/**
 * 获取搜索建议
 * @param keyword 搜索关键词
 */
export const getSearchSuggestions = async (keyword: string) => {
  console.log('[API] getSearchSuggestions: 开始执行');

  if (!keyword || !keyword.trim()) {
    return Promise.resolve([]);
  }

  console.log(`[API] getSearchSuggestions: 准备请求，关键词: "${keyword}"`);

  try {
    let responseData: KugouSuggestionResponse;
    if (isElectron) {
      console.log('[API] Running in Electron, using IPC proxy.');
      responseData = await window.api.getSearchSuggestions(keyword);
    } else {
      // 非 Electron 环境下，使用接口
      const res = await request.get<NeteaseSuggestResult>('/search/suggest', {
        params: { keywords: keyword }
      });

      const result = res?.data?.result || {};
      const names: string[] = [];
      if (Array.isArray(result.songs)) names.push(...result.songs.map((s) => s.name));
      if (Array.isArray(result.artists)) names.push(...result.artists.map((a) => a.name));
      if (Array.isArray(result.albums)) names.push(...result.albums.map((al) => al.name));

      // 去重并截取前10个
      const unique = Array.from(new Set(names)).slice(0, 10);
      console.log('[API] getSearchSuggestions: 解析成功:', unique);
      return unique;
    }

    if (responseData && Array.isArray(responseData.data)) {
      const suggestions = responseData.data.map((item) => item.keyword).slice(0, 10);
      console.log('[API] getSearchSuggestions: 成功解析建议:', suggestions);
      return suggestions;
    }

    console.warn('[API] getSearchSuggestions: 响应数据格式不正确，返回空数组。');
    return [];
  } catch (error) {
    console.error('[API] getSearchSuggestions: 请求失败，错误信息:', error);
    return [];
  }
};
