import openCCData from "./openccData.json" with { type: "json" };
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


const dictionary = new Map<string, string>();
const lengths = new Map<string, number>();
for (const chunk of openCCData.chunks) {
  for (const pair of chunk.split(' ')) {
    const [key, value] = pair.split('=');
    dictionary.set(key, value);
    const initial = Array.from(key)[0];
    lengths.set(initial, Math.max(lengths.get(initial) ?? 1, Array.from(key).length));
  }
}

export function foldTraditionalChinese(value: string): string {
  const chars = Array.from(value || '');
  let out = '';
  for (let i = 0; i < chars.length;) {
    const first = chars[i];
    let n = Math.min(lengths.get(first) ?? 1, chars.length - i);
    while (n > 1 && !dictionary.has(chars.slice(i, i + n).join(''))) n--;
    out += dictionary.get(n === 1 ? first : chars.slice(i, i + n).join('')) ?? first;
    i += n;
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
