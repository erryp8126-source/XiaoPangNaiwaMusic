export const EXTERNAL_TRACK_ID_PREFIX = 'ext_';

export type ExternalTrackProvider = 'joox' | 'migu' | 'qq' | 'generic';

export interface ExternalTrackMeta {
  provider: ExternalTrackProvider;
  trackId: string;
  picId?: string;
  lyricId?: string;
}

const VALID_PROVIDERS = new Set<string>(['joox', 'migu', 'qq', 'generic']);
const EXTERNAL_ID_RE = /^ext_(joox|migu|qq|generic)_([A-Za-z0-9_-]{1,160})$/;

function upgradeCoverUrlHttps(rawUrl: string | undefined | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return `https://${trimmed.slice(7)}`;
  return trimmed;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let base64 = '';
  if (typeof btoa === 'function') {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    base64 = btoa(binary);
  } else if (typeof Buffer !== 'undefined') {
    base64 = Buffer.from(bytes).toString('base64');
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(b64url: string): string | null {
  try {
    let base64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
    } else {
      return null;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

export function encodeExternalTrackId(
  provider: ExternalTrackProvider,
  rawId: string
): string {
  const cleanProvider: ExternalTrackProvider = VALID_PROVIDERS.has(provider)
    ? provider
    : 'generic';
  const cleanRaw = String(rawId || '').trim();
  const seed = cleanRaw || `fallback_${fnv1aHex(cleanProvider)}`;
  let encoded = toBase64Url(seed);
  if (!encoded || encoded.length > 160) {
    encoded = toBase64Url(`h_${fnv1aHex(seed)}`);
  }
  return `${EXTERNAL_TRACK_ID_PREFIX}${cleanProvider}_${encoded}`;
}

export function decodeExternalTrackId(
  id: string | number | null | undefined
): { provider: ExternalTrackProvider; rawId: string } | null {
  if (typeof id !== 'string') return null;
  const match = EXTERNAL_ID_RE.exec(id.trim());
  if (!match) return null;
  const provider = match[1] as ExternalTrackProvider;
  const rawId = fromBase64Url(match[2]);
  if (!rawId) return null;
  return { provider, rawId };
}

export function isExternalTrackId(id: string | number | null | undefined): boolean {
  return typeof id === 'string' && EXTERNAL_ID_RE.test(id.trim());
}

export function isExternalSong(song: any): boolean {
  if (!song || typeof song !== 'object') return false;
  return (
    song.source === 'external' ||
    isExternalTrackId(song.id) ||
    Boolean(song.externalTrack?.provider)
  );
}

export function normalizeFavoriteTrackId(id: number | string): number | string {
  if (typeof id === 'number') return id;
  const trimmed = String(id ?? '').trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return trimmed;
}

export function resolveExternalCoverUrl(
  provider: ExternalTrackProvider,
  picIdOrUrl?: string
): string {
  const clean = String(picIdOrUrl || '').trim();
  if (!clean) return '';
  if (/^(https?:)?\/\//i.test(clean)) {
    try {
      const url = new URL(upgradeCoverUrlHttps(clean));
      if (url.hostname === 'image.joox.com' &&
          !/^\/JOOXcover\/0\/[a-f0-9]{8,40}\/500$/i.test(url.pathname)) return '';
      return url.href;
    } catch {
      return '';
    }
  }
  if (provider === 'joox' && /^[0-9a-f]{8,40}$/i.test(clean)) {
    return `https://image.joox.com/JOOXcover/0/${clean}/500`;
  }
  if (provider === 'qq' && /^[A-Za-z0-9]{6,32}$/.test(clean)) {
    return `https://y.qq.com/music/photo_new/T002R300x300M000${clean}.jpg`;
  }
  return '';
}

export interface ExternalFavoriteSnapshot {
  id: string;
  name: string;
  artists: { name: string }[];
  album: string;
  dt: number;
  picUrl: string;
  externalTrack: ExternalTrackMeta;
}

export function compactExternalFavorite(track: any): ExternalFavoriteSnapshot | undefined {
  const decoded = decodeExternalTrackId(track?.id);
  if (!decoded) return;
  const text = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  const name = text(track.name, 200);
  if (!name) return;
  const album = track.al || track.album || track.song?.album;
  const people = track.ar || track.artists || track.song?.artists;
  const duration = Number(track.dt || track.duration || track.song?.duration);
  const picId = text(track.externalTrack?.picId, 160);
  const lyricId = text(track.externalTrack?.lyricId, 160);
  return {
    id: track.id.trim(),
    name,
    artists: Array.isArray(people) ? people.slice(0, 16).map((person) => ({ name: text(person?.name, 120) })).filter((person) => person.name) : [],
    album: text(typeof album === 'string' ? album : album?.name, 200),
    dt: Number.isFinite(duration) && duration > 0 ? duration : 0,
    picUrl: resolveExternalCoverUrl(decoded.provider, text(track.picUrl || album?.picUrl, 1024)),
    externalTrack: {
      provider: decoded.provider,
      trackId: text(track.externalTrack?.trackId, 256) || decoded.rawId,
      ...(picId ? { picId } : {}),
      ...(lyricId ? { lyricId } : {})
    }
  };
}

export function toExternalSongResult(raw: any): any {
  const providerRaw = String(raw?.provider || raw?.externalTrack?.provider || 'joox')
    .trim()
    .toLowerCase();
  const provider: ExternalTrackProvider = VALID_PROVIDERS.has(providerRaw)
    ? (providerRaw as ExternalTrackProvider)
    : 'generic';

  const trackId = String(
    raw?.trackId || raw?.externalTrack?.trackId || raw?.url_id || raw?.id || ''
  ).trim();
  const id = isExternalTrackId(raw?.id)
    ? String(raw.id).trim()
    : encodeExternalTrackId(
        provider,
        trackId || `${String(raw?.name || '')}_${String(raw?.album || '')}`
      );

  const picId = String(raw?.picId || raw?.pic_id || raw?.externalTrack?.picId || '').trim();
  const lyricId = String(
    raw?.lyricId || raw?.lyric_id || raw?.externalTrack?.lyricId || trackId
  ).trim();

  const picUrl =
    resolveExternalCoverUrl(provider, raw?.picUrl) ||
    resolveExternalCoverUrl(provider, picId);

  const rawArtists = Array.isArray(raw?.artists)
    ? raw.artists
    : Array.isArray(raw?.ar)
      ? raw.ar
      : Array.isArray(raw?.artist)
        ? raw.artist
        : raw?.artist
          ? [raw.artist]
          : [];

  const normalizedArtists = rawArtists
    .map((a: any) =>
      typeof a === 'string'
        ? { id: 0, name: a.trim() }
        : { id: Number(a?.id) || 0, name: String(a?.name || '').trim() }
    )
    .filter((a: any) => Boolean(a.name));

  const artists =
    normalizedArtists.length > 0 ? normalizedArtists : [{ id: 0, name: '未知歌手' }];

  const albumName =
    typeof raw?.album === 'string'
      ? raw.album.trim()
      : String(raw?.album?.name || raw?.al?.name || '').trim();

  const album = {
    id: 0,
    name: albumName,
    picUrl
  };

  const dt = Number(raw?.dt || raw?.duration || 0) || 0;
  const name = String(raw?.name || '未知歌曲').trim();

  return {
    id,
    name,
    picUrl,
    ar: artists,
    artists,
    al: album,
    album,
    dt,
    duration: dt,
    count: 0,
    source: 'external',
    externalTrack: {
      provider,
      trackId: trackId || decodeExternalTrackId(id)?.rawId || '',
      ...(picId ? { picId } : {}),
      ...(lyricId ? { lyricId } : {})
    },
    song: {
      id,
      name,
      artists,
      album,
      duration: dt
    }
  };
}

export function buildGenericExternalSongResult(
  raw: { title: string; artist: string; album?: string; durationMs?: number },
  idx: number = 0
): any {
  const title = String(raw?.title || '').trim() || '未知歌曲';
  const artistText = String(raw?.artist || '').trim();
  const artists = artistText
    ? artistText
        .split(/[/、&|]+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => ({ id: 0, name: part }))
    : [{ id: 0, name: '未知歌手' }];
  const seed = `g_${fnv1aHex(`${title}|${artistText}|${idx}`)}`;
  const id = encodeExternalTrackId('generic', seed);
  const dt = Number(raw?.durationMs) || 0;
  const album = {
    id: 0,
    name: String(raw?.album || '').trim(),
    picUrl: ''
  };

  return {
    id,
    name: title,
    picUrl: '',
    ar: artists,
    artists,
    al: album,
    album,
    dt,
    duration: dt,
    count: 0,
    source: 'external',
    externalTrack: {
      provider: 'generic',
      trackId: seed
    },
    song: {
      id,
      name: title,
      artists,
      album,
      duration: dt
    }
  };
}
