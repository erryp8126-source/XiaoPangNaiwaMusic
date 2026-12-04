export type Provider = "qq" | "joox" | "migu";
type Status = "ok" | "timeout" | "error";
export interface CatalogSong {
  provider: Provider;
  trackId: string;
  picId?: string;
  lyricId?: string;
  picUrl: string;
  name: string;
  artists: Array<{ id: number; name: string }>;
  album: string;
  dt: number;
}
export type CatalogPage = { songs: CatalogSong[]; full: boolean };
type Pages = Partial<Record<Provider, number>>;
type Loader = (page: number) => Promise<CatalogPage>;
const providers = ["qq", "joox", "migu"] as const;
const ttl = 300_000;

export function parseCatalogPages(raw: unknown): Pages | null {
  try {
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!data || typeof data !== "object") return null;
    return Object.fromEntries(providers.filter((key) =>
      Number.isInteger(data[key]) && data[key] >= 0 && data[key] <= 10
    ).map((key) => [key, data[key]]));
  } catch {
    return null;
  }
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase()
    .replace(/\b(?:featuring|feat|ft)\b\.?\s*/g, "feat ")
    .replace(/\s*([()])\s*/g, "$1").replace(/\s+/g, " ").trim();
}

function identity(song: CatalogSong): string {
  const artists = song.artists.map(({name}) => normalize(name));
  const title = normalize(song.name).replace(/(?:\(feat ([^)]*)\)| feat (.+))$/g, (_, a, b) => {
    artists.push(...String(a || b).split(/\s*(?:,|&|、|\/|\band\b)\s*/).map(normalize));
    return "";
  });
  return JSON.stringify([title, [...new Set(artists.filter(Boolean))].sort()]);
}

export function jooxCover(picId: string): string {
  return /^[a-f0-9]{8,40}$/i.test(picId) ? `https://image.joox.com/JOOXcover/0/${picId}/500` : "";
}

export function rankCatalog(songs: CatalogSong[], query: string): CatalogSong[] {
  const covers = new Map(songs.filter((s) => s.provider === "migu" && s.picUrl).map((s) => [identity(s), s.picUrl]));
  const unique = new Map<string, CatalogSong>();
  const direct = (s: CatalogSong) => s.provider === "joox" || s.provider === "qq";
  for (const item of songs) {
    const key = identity(item);
    const song = item.provider === "joox" ? { ...item, picUrl: covers.get(key) || jooxCover(item.picId || "") } : item;
    const old = unique.get(key);
    if (!old || (direct(song) && !direct(old))) unique.set(key, song);
  }
  const keyword = normalize(query);
  const artistQuery = songs.some((s) => s.artists.some((a) => normalize(a.name) === keyword));
  const rank = (song: CatalogSong) => {
    const title = normalize(song.name);
    const variant = song.artists.length > 1 ||
      /\b(live|cover|karaoke|instrumental|dj|ktv|feat)\b|合唱|翻唱|伴奏|现场|現場|混音/i.test(title);
    const first = normalize(song.artists[0]?.name || "") === keyword;
    const titleScore = title === keyword ? 3 : title.startsWith(keyword) ? 2 : title.includes(keyword) ? 1 : 0;
    return Number(artistQuery && first) * 8 + Number(!variant) * 4 + titleScore;
  };
  return [...unique.values()].sort((a, b) => rank(b) - rank(a));
}

export function createCatalogSearch(now = Date.now, delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))) {
  const cache = new Map<string, { expiry: number; result: Promise<CatalogPage> }>();
  return async (keywords: string, page: number, limit: number, cursors: Pages | null,
    accountKey: string, loaders: Partial<Record<Provider, Loader>>) => {
    const results = await Promise.all(providers.flatMap((provider) => {
      const loader = loaders[provider];
      const current = cursors ? (cursors[provider] ?? 0) : page;
      if (!loader || !current) return [];
      return [(async () => {
        const key = JSON.stringify([provider, keywords, current, limit, provider === "qq" ? accountKey : ""]);
        let cached = cache.get(key);
        if (!cached || cached.expiry <= now()) {
          const result = (async () => {
            try { return await loader(current); }
            catch { await delay(250); return loader(current); }
          })();
          cached = { expiry: now() + ttl, result };
          const entry = cached;
          cache.delete(key);
          cache.set(key, entry);
          if (cache.size > 256) cache.delete(cache.keys().next().value!);
          void result.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
        }
        try {
          const data = await cached.result;
          return { provider, status: "ok" as Status, songs: data.songs, next: data.full && current < 10 ? current + 1 : 0 };
        } catch (error) {
          const status: Status = /timeout|timed out|abort/i.test(String(error)) ? "timeout" : "error";
          return { provider, status, songs: [], next: current };
        }
      })()];
    }));
    return {
      songs: rankCatalog(results.flatMap((r) => r.songs), keywords),
      providers: Object.fromEntries(results.map((r) => [r.provider, r.status])),
      nextPages: Object.fromEntries(results.map((r) => [r.provider, r.next])),
      hasMore: results.some((r) => r.status === "ok" && r.next > 0),
    };
  };
}
