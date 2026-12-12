export type CatalogPages = Partial<Record<'qq' | 'joox' | 'migu', number>>;
export type CatalogProviders = Partial<Record<keyof CatalogPages, 'ok' | 'timeout' | 'error'>>;

export function catalogUnavailable(providers: CatalogProviders | undefined): boolean {
  const statuses = Object.values(providers || {});
  return statuses.length === 0 || statuses.some((status) => status !== 'ok');
}

export interface CatalogViewState {
  showRetryBanner: boolean;
  showEmptyState: boolean;
  showNoMore: boolean;
}

export function resolveCatalogViewState(params: {
  isExternal: boolean;
  loading: boolean;
  isResultEmpty: boolean;
  hasMore: boolean;
  catalogFailed: boolean;
}): CatalogViewState {
  const unavailable = params.isExternal && params.catalogFailed;
  return {
    showRetryBanner: unavailable,
    showEmptyState: !params.loading && params.isResultEmpty && !unavailable,
    showNoMore: !params.loading && !params.hasMore && !params.isResultEmpty && !unavailable,
  };
}

const TRAD_CHINESE_CHARS =
  '倫盤風愛約說楓軌跡雙節髮聽夢淚遠開門雲廣場蘭華寫給過還這裡裏來為時國樂聲響歡傷舊歲藍紅綠黃龍飛鳥魚樹葉園橋樓號點線網電話語詞詩畫書學師親媽爺兒孫邊頭臉氣鐵銀鐘鏡問聞陽陰陣際離難願顫飄飯飲館騎驚驗體麥齊齒龜傑軒駿凱偉輝麗靜櫻煙燈螢戀憶遺獨嘆轉輕錯鎖鑰斷絕溫暖濃淺漸滿漢灣濤潔潤溼無盡當異瘋癡睜見覺觸記許訴試誰談謝變讓讚貝貴買賣賞贏車輪輩辦辭達違遙選鄉鄰鋼錄鎮長閃閉閒間閣閱關隊階隨隱雜雞靈韓韻頁頂順須頑頓領顏題類顧顯養餘馬馳驅驟鮮鳴鳳鴉鶴鷹黨聖誕説擱頤戰東萬寧與實對會樣經動麼認總結終於從後隻個們沒別著現卻該應種視劇發蕭範絲臺檯颱藉儘衝嚮鬱豔甦臟齣妝掛灑淵潛灘爐爭牆猶獅獎環療眾礎禮禱稱穀競籌簽紀純紙級紛細紳紹絨莊蒼蓋蓮蔣蔭陳陸霧麵麪頃項頌預頒顆額顛島簡單蝸捲鳩鬥義綱術喬機塵棧廢課';
const SIMP_CHINESE_CHARS =
  '伦盘风爱约说枫轨迹双节发听梦泪远开门云广场兰华写给过还这里里来为时国乐声响欢伤旧岁蓝红绿黄龙飞鸟鱼树叶园桥楼号点线网电话语词诗画书学师亲妈爷儿孙边头脸气铁银钟镜问闻阳阴阵际离难愿颤飘饭饮馆骑惊验体麦齐齿龟杰轩骏凯伟辉丽静樱烟灯萤恋忆遗独叹转轻错锁钥断绝温暖浓浅渐满汉湾涛洁润湿无尽当异疯痴睁见觉触记许诉试谁谈谢变让赞贝贵买卖赏赢车轮辈办辞达违遥选乡邻钢录镇长闪闭闲间阁阅关队阶随隐杂鸡灵韩韵页顶顺须顽顿领颜题类顾显养余马驰驱骤鲜鸣凤鸦鹤鹰党圣诞说搁颐战东万宁与实对会样经动么认总结终于从后只个们没别着现却该应种视剧发萧范丝台台台借尽冲向郁艳苏脏出妆挂洒渊潜滩炉争墙犹狮奖环疗众础礼祷称谷竞筹签纪纯纸级纷细绅绍绒庄苍盖莲蒋荫陈陆雾面面顷项颂预颁颗额颠岛简单蜗卷鸠斗义纲术乔机尘栈废课';
const TRAD_TO_SIMP_MAP = new Map<string, string>(
  Array.from(TRAD_CHINESE_CHARS).map((ch, idx) => [ch, SIMP_CHINESE_CHARS[idx] ?? ch])
);

export function foldTraditionalChinese(value: string): string {
  if (!value) return '';
  let out = '';
  for (const ch of value) {
    out += TRAD_TO_SIMP_MAP.get(ch) ?? ch;
  }
  return out;
}

export function normalizeCatalogText(value: string): string {
  return foldTraditionalChinese(value.normalize('NFKC'))
    .replace(/[【〔「[]/g, '(')
    .replace(/[】〕」\]]/g, ')')
    .toLowerCase()
    .replace(/(?<![a-z])(?:featuring|feat|ft)(?![a-z])\.?\s*/g, 'feat ')
    .replace(/\s*([()])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

interface Recording {
  name: string;
  artists?: { name: string }[];
  album?: string | { name?: string };
  al?: { name?: string };
  dt?: number;
  duration?: number;
}

export function groupCatalogRecordings<T extends Recording>(
  items: T[],
  source: (item: T) => string,
  trackId: (item: T) => string
): T[][] {
  const groups: T[][] = [];
  const byTrack = new Set<string>();
  const byTitle = new Map<string, T[][]>();
  const album = (song: T) => normalizeCatalogText(
    (typeof song.album === 'string' ? song.album : song.album?.name || song.al?.name) || ''
  );
  const duration = (song: T) => Number(song.dt || song.duration) || 0;
  const compatible = (a: T, b: T) => {
    const aAlbum = album(a), bAlbum = album(b);
    const aDuration = duration(a), bDuration = duration(b);
    return (source(a) !== source(b) || !trackId(a) || !trackId(b) || trackId(a) === trackId(b))
      && (!aAlbum || !bAlbum || aAlbum === bAlbum)
      && (!aDuration || !bDuration || Math.abs(aDuration - bDuration) <= 2000);
  };
  for (const song of items) {
    const artists = (song.artists || []).map((artist) => normalizeCatalogText(artist.name));
    const title = normalizeCatalogText(song.name).replace(/(?:\(feat ([^)]*)\)| feat (.+))$/g, (_, a, b) => {
      artists.push(...String(a || b).split(/\s*(?:,|&|、|\/|\band\b)\s*/).map(normalizeCatalogText));
      return '';
    });
    const key = JSON.stringify([title, [...new Set(artists.filter(Boolean))].sort()]);
    const id = trackId(song);
    const track = JSON.stringify([source(song), id]);
    if (id && byTrack.has(track)) continue;
    const candidates = byTitle.get(key) || [];
    const matches = candidates.filter((group) => group.every((other) => compatible(song, other)));
    let group = matches.length === 1 ? matches[0] : undefined;
    if (!group) {
      group = [];
      candidates.push(group);
      byTitle.set(key, candidates);
      groups.push(group);
    }
    group.push(song);
    if (id) byTrack.add(track);
  }
  return groups;
}

interface CatalogItem extends Recording {
  id: string | number;
  picUrl?: string;
  externalTrack?: { provider: string };
}

export function mergeCatalogSongs<T extends CatalogItem>(existing: T[], incoming: T[]): T[] {
  const provider = (song: T) => song.externalTrack?.provider || (song as any).provider || '';
  return groupCatalogRecordings([...existing, ...incoming], provider, (song) => String(song.id))
    .map((group) => {
      const chosen = group.find((song) => ['qq', 'joox'].includes(provider(song))) || group[0];
      if (provider(chosen) === 'joox') {
        const miguCover = group.find((item) => provider(item) === 'migu' && item.picUrl)?.picUrl;
        if (miguCover && miguCover !== chosen.picUrl) {
          const next: any = { ...chosen, picUrl: miguCover };
          if (next.al && typeof next.al === 'object') next.al = { ...next.al, picUrl: miguCover };
          if (next.album && typeof next.album === 'object') next.album = { ...next.album, picUrl: miguCover };
          if (next.song?.album && typeof next.song.album === 'object') {
            next.song = { ...next.song, album: { ...next.song.album, picUrl: miguCover } };
          }
          return next as T;
        }
      }
      return chosen;
    });
}

export function createCatalogResponseCache<T>(now = Date.now) {
  const entries = new Map<string, { value: T; expires: number }>();
  return {
    get(key: string): T | undefined {
      const item = entries.get(key);
      if (!item || item.expires > now()) return item?.value;
      entries.delete(key);
      return undefined;
    },
    save(key: string, value: T, providers: CatalogProviders | undefined) {
      if (!Object.keys(providers || {}).length || catalogUnavailable(providers)) return;
      entries.delete(key);
      entries.set(key, { value, expires: now() + 300_000 });
      if (entries.size > 40) entries.delete(entries.keys().next().value!);
    }
  };
}


export function createSearchBatchGuard(readContext: () => readonly unknown[]) {
  let generation = 0;
  return {
    invalidate() { generation++; },
    start() {
      const id = ++generation;
      const context = readContext();
      return () => id === generation && readContext().every((value, index) => value === context[index]);
    }
  };
}
