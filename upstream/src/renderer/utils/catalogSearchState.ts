export type CatalogPages = Partial<Record<'qq' | 'joox' | 'migu', number>>;
export type CatalogProviders = Partial<Record<keyof CatalogPages, 'ok' | 'timeout' | 'error'>>;

export function catalogUnavailable(providers: CatalogProviders | undefined): boolean {
  return Object.values(providers || {}).some((status) => status !== 'ok');
}

interface CatalogItem {
  id: string | number;
  name: string;
  artists?: { name: string }[];
  externalTrack?: { provider: string };
}

export function mergeCatalogSongs<T extends CatalogItem>(existing: T[], incoming: T[]): T[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
    .replace(/\b(?:featuring|feat|ft)\b\.?\s*/g, 'feat ')
    .replace(/\s*([()])\s*/g, '$1').replace(/\s+/g, ' ').trim();
  const byTrack = new Map<string, string>();
  const songs = new Map<string, T>();
  const isDirect = (song: T) => ['qq', 'joox'].includes(song.externalTrack?.provider || '');
  for (const song of [...existing, ...incoming]) {
    const artists = (song.artists || []).map((artist) => normalize(artist.name));
    const title = normalize(song.name).replace(/(?:\(feat ([^)]*)\)| feat (.+))$/g, (_, a, b) => {
      artists.push(...String(a || b).split(/\s*(?:,|&|、|\/|\band\b)\s*/).map(normalize));
      return '';
    });
    const track = String(song.id);
    const key = byTrack.get(track) || JSON.stringify([title, [...new Set(artists.filter(Boolean))].sort()]);
    byTrack.set(track, key);
    const previous = songs.get(key);
    if (!previous || (!isDirect(previous) && isDirect(song))) songs.set(key, song);
  }
  return [...songs.values()];
}

export function createCatalogResponseCache<T>(now = Date.now) {
  const entries = new Map<string, { value: T; expires: number }>();
  return {
    get(key: string): T | undefined {
      const item = entries.get(key);
      if (!item || item.expires > now()) return item?.value;
      entries.delete(key);
    },
    save(key: string, value: T, providers: CatalogProviders | undefined) {
      if (!Object.keys(providers || {}).length || catalogUnavailable(providers)) return;
      entries.delete(key);
      entries.set(key, { value, expires: now() + 300_000 });
      if (entries.size > 40) entries.delete(entries.keys().next().value!);
    }
  };
}
