import { useDateFormat } from '@vueuse/core';
import axios from 'axios';

import { fetchRemoteRelease, type RemoteRelease } from './remoteRelease';
import { compareSemver } from './updatePromptPolicy';

import config from '../../../package.json';

interface ProxyNode {
  url: string;
  server: string;
  ip: string;
  location: string;
  latency: number;
  speed: number;
}

interface ProxyResponse {
  code: number;
  msg: string;
  data: ProxyNode[];
  total: number;
  update_time: string;
}

export interface UpdateResult {
  remoteRelease?: RemoteRelease;
  hasUpdate: boolean;
  latestVersion: string;
  currentVersion: string;
  releaseInfo: {
    tag_name: string;
    body: string;
    html_url: string;
    assets: Array<{
      browser_download_url: string;
      name: string;
    }>;
  } | null;
}

// 缓存相关配置
const CACHE_KEY = 'github_proxy_nodes';
const CACHE_EXPIRE_TIME = 1000 * 60 * 10; // 10分钟过期

// 请求配置
const REQUEST_TIMEOUT = 2000; // 2秒超时

/**
 * 从缓存获取代理节点
 */
const getCachedProxyNodes = (): { nodes: string[]; timestamp: number } | null => {
  const cached = localStorage.getItem(CACHE_KEY);
  if (cached) {
    const { nodes, timestamp } = JSON.parse(cached);
    if (Date.now() - timestamp < CACHE_EXPIRE_TIME) {
      return { nodes, timestamp };
    }
  }
  return null;
};

/**
 * 缓存代理节点
 */
const cacheProxyNodes = (nodes: string[]) => {
  localStorage.setItem(
    CACHE_KEY,
    JSON.stringify({
      nodes,
      timestamp: Date.now()
    })
  );
};

/**
 * 获取代理节点列表
 */
export const getProxyNodes = async (): Promise<string[]> => {
  // 尝试从缓存获取
  const cached = getCachedProxyNodes();
  if (cached) {
    return cached.nodes;
  }

  try {
    // 获取最新代理节点
    const { data } = await axios.get<ProxyResponse>('https://api.akams.cn/github', {
      timeout: REQUEST_TIMEOUT
    });
    if (data.code === 200) {
      // 按速度排序并获取前10个节点
      const nodes = data.data
        .sort((a, b) => b.speed - a.speed)
        .slice(0, 10)
        .map((node) => node.url);

      // 缓存节点
      cacheProxyNodes(nodes);
      return nodes;
    }
  } catch (error) {
    console.error('获取代理节点失败:', error);
  }

  // 使用备用节点
  return [
    'https://gh.lk.cc',
    'https://ghproxy.cn',
    'https://ghproxy.net',
    'https://gitproxy.click',
    'https://github.tbedu.top',
    'https://github.moeyy.xyz'
  ];
};

/**
 * 格式化时间
 */
export const formatDate = (dateStr: string): string => {
  return useDateFormat(new Date(dateStr), 'YYYY-MM-DD HH:mm').value;
};

/**
 * 比较两个版本号
 * @param v1 版本号1
 * @param v2 版本号2
 * @returns 如果v1大于v2返回1，如果v1小于v2返回-1，如果相等返回0
 */
export const compareVersions = compareSemver;

export async function checkUpdate(currentVersion: string = config.version): Promise<UpdateResult | null> {
  const remoteRelease = await fetchRemoteRelease();
  if (!remoteRelease?.version) return null;
  const { version, notes, releaseUrl, apkUrl } = remoteRelease;
  const hasUpdate = compareSemver(version, currentVersion) > 0;
  return {
    hasUpdate,
    latestVersion: version,
    currentVersion,
    remoteRelease,
    releaseInfo: hasUpdate ? {
      tag_name: version,
      body: notes,
      html_url: releaseUrl,
      assets: apkUrl ? [{ name: 'Android APK', browser_download_url: apkUrl }] : []
    } : null
  };
}
