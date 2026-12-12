const repo = 'erryp8126-source/XiaoPangNaiwaMusic';

type Release = {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: { name?: string }[];
};

// 手机发行版可能排在最近一次桌面发行版之前。按发布时间向前找，限制总请求时间和页数。
export async function findWindowsFeed(
  fetchPage: (url: string, init: RequestInit) => Promise<Response>
): Promise<string | null> {
  const signal = AbortSignal.timeout(10000);
  for (let page = 1; page <= 5; page++) {
    const response = await fetchPage(
      'https://api.github.com/repos/' + repo + '/releases?per_page=50&page=' + page,
      { signal, headers: { Accept: 'application/vnd.github+json' } }
    );
    if (!response.ok) throw new Error('版本服务暂时不可用');
    const releases: Release[] = await response.json();
    if (!Array.isArray(releases)) throw new Error('无法读取版本信息');
    for (const entry of releases) {
      const tag = entry?.tag_name;
      if (!tag || entry.draft || entry.prerelease || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(tag)) continue;
      const assets = entry.assets;
      if (Array.isArray(assets) && assets.some(a => a?.name === 'latest.yml') &&
          assets.some(a => /\.exe$/i.test(a?.name || ''))) {
        return 'https://github.com/' + repo + '/releases/download/' + encodeURIComponent(tag) + '/';
      }
    }
    if (releases.length < 50) break;
  }
  return null;
}
