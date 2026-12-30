export const EXTERNAL_TRACK_ID_PREFIX = 'ext_';

export type ExternalTrackProvider = 'joox' | 'migu' | 'qq' | 'generic';

export interface ExternalTrackMeta {
  provider: ExternalTrackProvider;
  guestRestricted?: boolean;
  trackId: string;
  picId?: string;
  lyricId?: string;
}

const VALID_PROVIDERS = new Set<string>(['joox', 'migu', 'qq', 'generic']);
const EXTERNAL_ID_RE = /^ext_(joox|migu|qq|generic)_([A-Za-z0-9_-]{1,160})$/;
const QQ_SONG_MID_RE = /^[A-Za-z0-9]{6,32}$/;

/**
 * 校验 QQ 音乐 songmid：6-32 位字母数字，且至少包含一个 ASCII 字母，
 * 避免把纯数字网易云 ID、目录序号或哈希字符串误当成 QQ songmid。
 */
export function isValidQqSongMid(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return QQ_SONG_MID_RE.test(trimmed) && /[A-Za-z]/.test(trimmed);
}

function collectValidArtistNames(rawList: unknown): string[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const names: string[] = [];
  for (const item of rawList) {
    let candidate = '';
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rawName = (item as { name?: unknown }).name;
      if (typeof rawName === 'string') {
        candidate = rawName.trim();
      }
    }
    if (candidate) {
      names.push(candidate);
    }
  }
  return names;
}

/**
 * 提取曲目有效歌手名列表：
 * - 按 `ar` -> `artists` -> `song.artists` -> `song.ar` 优先级选取第一组确有有效名字的歌手
 * - 避免空数组或全无效占位（null / {} / 空串 / 非字符串）遮蔽后续可用字段
 * - 保留原有顺序、去空，绝不输出 `[object Object]`
 */
export function extractTrackArtistNames(track: any): string[] {
  if (!track || typeof track !== 'object') return [];
  const candidateGroups: unknown[] = [
    track.ar,
    track.artists,
    track.song?.artists,
    track.song?.ar
  ];
  for (const group of candidateGroups) {
    const names = collectValidArtistNames(group);
    if (names.length > 0) return names;
  }
  if (Array.isArray(track.artist)) {
    const names = collectValidArtistNames(track.artist);
    if (names.length > 0) return names;
  } else if (typeof track.artist === 'string') {
    const trimmed = track.artist.trim();
    if (trimmed) return [trimmed];
  }
  return [];
}

/**
 * 格式化曲目歌手检索串：
 * - 单歌手原样保留内部空格（如 `Noble Music Project`、`Johann Pachelbel`）
 * - 多歌手使用 ` / ` 分隔，保留多歌手边界并兼容 Android `PlatformAuthProxy` / `MusicUnblockEngine` 的歌手分隔语义
 */
export function formatTrackArtistsForSearch(track: any): string {
  return extractTrackArtistNames(track).join(' / ');
}

function parsePositiveFiniteMs(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean' || typeof raw === 'object') {
    return 0;
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * 对齐曲目时长（毫秒）：按 `dt` -> `duration` -> `song.duration` -> `song.dt`
 * 取首个有效正有限毫秒数，避免 0 / NaN / 空值遮蔽后续有效时长。
 */
export function extractTrackDurationMs(track: any): number {
  if (!track || typeof track !== 'object') return 0;
  const candidates: unknown[] = [
    track.dt,
    track.duration,
    track.song?.duration,
    track.song?.dt
  ];
  for (const val of candidates) {
    const ms = parsePositiveFiniteMs(val);
    if (ms > 0) return ms;
  }
  return 0;
}

/**
 * 仅从明确的 QQ 音乐外部曲目来源提取可验证的精确 songmid：
 * - 拒绝非 QQ 曲目（netease/local/bilibili/migu/joox/generic 等）
 * - 同时存在 id 编码 mid 与 externalTrack.trackId 时必须一致，冲突即返回 null
 * - 绝不读取其他平台 ID、albumMid 或 lyricId 充当 songmid
 */
export function extractVerifiedQqMidFromTrack(track: any): string | null {
  if (!track || typeof track !== 'object') return null;
  if (track.isPodcast || track.bvid) return null;
  const source = typeof track.source === 'string' ? track.source.trim().toLowerCase() : '';
  if (source === 'netease' || source === 'local' || source === 'bilibili') return null;
  if (source && source !== 'external' && source !== 'qq') return null;

  const decoded = decodeExternalTrackId(track.id);
  if (decoded && decoded.provider !== 'qq') return null;

  const extProviderRaw =
    typeof track.externalTrack?.provider === 'string'
      ? track.externalTrack.provider.trim().toLowerCase()
      : '';
  if (extProviderRaw && extProviderRaw !== 'qq') return null;

  if (decoded?.provider !== 'qq' && extProviderRaw !== 'qq') return null;

  const decodedMid = decoded?.provider === 'qq' ? String(decoded.rawId || '').trim() : '';
  const extTrackId =
    extProviderRaw === 'qq' && typeof track.externalTrack?.trackId === 'string'
      ? track.externalTrack.trackId.trim()
      : '';

  if (decodedMid && extTrackId && decodedMid !== extTrackId) return null;
  const candidate = decodedMid || extTrackId;
  return isValidQqSongMid(candidate) ? candidate : null;
}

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

const UNKNOWN_ARTIST_NAMES = new Set(['未知歌手', 'unknown', 'unknown artist', 'various artists', '群星']);

function normalizeExternalMatchText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[【〔「[]/g, '(')
    .replace(/[】〕」\]]/g, ')')
    .toLowerCase()
    .replace(/(?<![a-z])(?:featuring|feat|ft)(?![a-z])\.?\s*/g, 'feat ')
    .replace(/\s*([()])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExternalTrackMatchSignature {
  key: string;
  durationMs: number;
}

/**
 * 为全网曲库曲目生成跨源匹配指纹（标题 + 排序去重歌手集合 + 时长），
 * 解决同一首歌在不同次搜索命中 qq / joox / migu 时因 ext_<provider>_* ID 漂移导致收藏状态不一致的问题。
 */
export function buildExternalTrackMatchSignature(
  track: any,
  textNormalizer: (value: string) => string = normalizeExternalMatchText
): ExternalTrackMatchSignature | null {
  if (!track || typeof track !== 'object') return null;
  const rawName = typeof track.name === 'string' ? track.name.trim() : '';
  if (!rawName) return null;

  const rawPeople = Array.isArray(track.ar)
    ? track.ar
    : Array.isArray(track.artists)
      ? track.artists
      : Array.isArray(track.song?.artists)
        ? track.song.artists
        : Array.isArray(track.artist)
          ? track.artist
          : typeof track.artist === 'string' && track.artist.trim()
            ? [track.artist]
            : [];

  const artists: string[] = [];
  for (const person of rawPeople) {
    const rawArtist = typeof person === 'string' ? person : person?.name;
    const norm = textNormalizer(String(rawArtist || ''));
    if (norm && !UNKNOWN_ARTIST_NAMES.has(norm)) {
      artists.push(norm);
    }
  }

  const title = textNormalizer(rawName)
    .replace(/(?:\(feat ([^)]*)\)| feat (.+))$/g, (_, a, b) => {
      const extra = String(a || b)
        .split(/\s*(?:,|&|、|\/|\band\b)\s*/)
        .map((part) => textNormalizer(part))
        .filter((part) => Boolean(part) && !UNKNOWN_ARTIST_NAMES.has(part));
      artists.push(...extra);
      return '';
    })
    .trim();

  const sortedArtists = Array.from(new Set(artists.filter(Boolean))).sort();
  if (!title || sortedArtists.length === 0) return null;

  const rawDuration = Number(track.dt || track.duration || track.song?.duration) || 0;
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

  return {
    key: JSON.stringify([title, sortedArtists]),
    durationMs
  };
}

export function areExternalTracksEquivalent(
  a: any,
  b: any,
  textNormalizer: (value: string) => string = normalizeExternalMatchText
): boolean {
  // 精确 ID 由收藏列表单独匹配。同平台的不同 ID 可能是不同录音。
  const left = decodeExternalTrackId(a?.id);
  const right = decodeExternalTrackId(b?.id);
  if (!left || !right || left.provider === right.provider) return false;
  const sigA = buildExternalTrackMatchSignature(a, textNormalizer);
  const sigB = buildExternalTrackMatchSignature(b, textNormalizer);
  if (!sigA || !sigB) return false;
  if (sigA.key !== sigB.key) return false;
  if (!sigA.durationMs || !sigB.durationMs || Math.abs(sigA.durationMs - sigB.durationMs) > 4000) {
    return false;
  }
  return true;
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
      ...(provider === 'migu' && raw?.guestRestricted === true ? { guestRestricted: true } : {}),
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
