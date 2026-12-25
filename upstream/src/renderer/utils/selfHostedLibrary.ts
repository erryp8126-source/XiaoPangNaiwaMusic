/**
 * 个人自托管曲库（OpenSubsonic / Navidrome + WebDAV）纯前端模块
 * - 零 Vue / 零 Store / 零第三方运行时依赖，可直接被 Node 单测导入
 * - 所有请求仅发往本机内置回环服务（http://127.0.0.1:<port>/selfhosted/*）并附带会话鉴权头 X-Alger-Token
 * - 绝不把账号密码或回环会话 Token 持久化至 localStorage；歌单持久化前自动剥离临时会话 Token，播放时实时重建
 */

import type { SongResult } from '../types/music';

export type SelfHostedServerType = 'subsonic' | 'webdav';
export type SelfHostedSubsonicView = 'random' | 'newest' | 'albums' | 'artists';

export interface SelfHostedServerSummary {
  id: string;
  name: string;
  type: SelfHostedServerType;
  baseUrl: string;
  username: string;
  rootPath: string;
  allowLanHttp: boolean;
  hasSecret: boolean;
}

export interface SelfHostedServerFormInput {
  id?: string;
  name: string;
  type: SelfHostedServerType;
  baseUrl: string;
  username: string;
  password?: string;
  rootPath?: string;
  allowLanHttp: boolean;
  hasSecret?: boolean;
}

export interface SelfHostedFolderItem {
  name: string;
  path: string;
}

export interface SelfHostedPlaylistItem {
  id: string;
  name: string;
  songCount: number;
  coverId?: string;
}

export interface SelfHostedAlbumItem {
  id: string;
  name: string;
  artist: string;
  songCount: number;
  year?: number;
  coverId?: string;
}

export interface SelfHostedArtistItem {
  id: string;
  name: string;
  albumCount: number;
  coverId?: string;
}

export interface SelfHostedTrackItem {
  itemId: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  sizeBytes: number;
  suffix: string;
  bitRateKbps: number;
  coverId: string;
}

export interface SelfHostedBrowseResponse {
  code: number;
  serverId: string;
  serverType: SelfHostedServerType;
  currentPath: string;
  parentPath: string | null;
  folders: SelfHostedFolderItem[];
  playlists: SelfHostedPlaylistItem[];
  albums: SelfHostedAlbumItem[];
  artists: SelfHostedArtistItem[];
  tracks: SelfHostedTrackItem[];
  message?: string;
}

export interface SelfHostedLyricResponse {
  code: number;
  source: 'subsonic' | 'external' | 'none';
  lrc: { lyric: string };
  tlyric: { lyric: string };
}

export interface SelfHostedTestResult {
  ok: boolean;
  message: string;
}

export interface SelfHostedEndpointOverride {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain']);
const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost'];
const CANONICAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0[xX][0-9a-fA-F]+)$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const AUTHORITY_USERINFO_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/;
const LOOPBACK_BASE_RE = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/;
const EPHEMERAL_SELFHOSTED_LOOPBACK_RE = /^http:\/\/127\.0\.0\.1:\d+\/selfhosted\//i;
const MAX_URL_LENGTH = 512;

function isValidLoopbackBaseUrl(raw: string): boolean {
  const m = LOOPBACK_BASE_RE.exec(raw);
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function isEphemeralSelfHostedLoopbackUrl(raw: unknown): boolean {
  return EPHEMERAL_SELFHOSTED_LOOPBACK_RE.test(String(raw || '').trim());
}

export function sanitizeSelfHostedTrackMeta(meta: unknown): SongResult['selfHostedTrack'] | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const m = meta as Record<string, unknown>;
  const serverId = String(m.serverId || '').trim();
  const itemId = String(m.itemId || '').trim();
  if (!serverId || !itemId) return undefined;
  const coverId = String(m.coverId || '').trim();
  const suffix = String(m.suffix || '').trim().toLowerCase();
  const bitRateKbps = Number(m.bitRateKbps) || 0;
  return {
    serverId,
    itemId,
    serverType: m.serverType === 'webdav' ? 'webdav' : 'subsonic',
    serverName: String(m.serverName || '').trim(),
    ...(coverId ? { coverId } : {}),
    ...(suffix ? { suffix } : {}),
    ...(bitRateKbps > 0 ? { bitRateKbps } : {})
  };
}

export function isRfc1918Ipv4Host(host: string): boolean {
  if (!CANONICAL_IPV4_RE.test(host.trim())) return false;
  const m = IPV4_RE.exec(host.trim());
  if (!m) return false;
  const octets = m.slice(1).map((v) => Number(v));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [b0, b1] = octets;
  return b0 === 10 || (b0 === 172 && b1 >= 16 && b1 <= 31) || (b0 === 192 && b1 === 168);
}

function isBlockedIpv4Literal(host: string): boolean {
  if (!CANONICAL_IPV4_RE.test(host.trim())) return true;
  const m = IPV4_RE.exec(host.trim());
  if (!m) return false;
  const octets = m.slice(1).map((v) => Number(v));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [b0, b1, b2] = octets;
  // 0.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 100.64.0.0/10, 192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4+
  if (b0 === 0 || b0 === 127 || b0 >= 224) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return true;
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;
  if (b0 === 198 && b1 === 51 && b2 === 100) return true;
  if (b0 === 203 && b1 === 0 && b2 === 113) return true;
  return false;
}

export function normalizeWebDavRootPath(rawPath: string | null | undefined): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || trimmed === '/') return '/';
  const segments = trimmed
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..' || s.includes('\\'))) {
    return '/';
  }
  return '/' + segments.join('/');
}

/**
 * 识别用户是否填写了局域网 RFC1918 HTTP 地址但尚未打开 allowLanHttp，用于表单一键引导开启
 */
export function detectLanHttpHint(rawUrl: string, allowLanHttp: boolean): boolean {
  if (allowLanHttp) return false;
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || AUTHORITY_USERINFO_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    return isRfc1918Ipv4Host(host);
  } catch {
    return false;
  }
}

export interface WebDavBreadcrumbItem {
  label: string;
  path: string;
}

/**
 * 将 WebDAV 当前目录切分为可点击面包屑（严格限定在 rootPath 目录树之内）
 */
export function buildWebDavBreadcrumbs(
  currentPath: string | null | undefined,
  rootPath: string | null | undefined
): WebDavBreadcrumbItem[] {
  const normRoot = normalizeWebDavRootPath(rootPath);
  const normCur = normalizeWebDavRootPath(currentPath);
  const rootLabel = normRoot === '/' ? '根目录' : normRoot.split('/').filter(Boolean).pop() || '根目录';
  const crumbs: WebDavBreadcrumbItem[] = [{ label: rootLabel, path: normRoot }];

  if (normCur === normRoot) return crumbs;
  if (normRoot !== '/' && !normCur.startsWith(`${normRoot}/`)) return crumbs;

  const rel = normRoot === '/' ? normCur.slice(1) : normCur.slice(normRoot.length + 1);
  const parts = rel.split('/').filter(Boolean);
  let acc = normRoot === '/' ? '' : normRoot;
  for (const part of parts) {
    acc = `${acc}/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

export function validateSelfHostedServerForm(
  input: SelfHostedServerFormInput,
  editingExisting = false
): { valid: boolean; error?: string; normalizedBaseUrl?: string; normalizedRootPath?: string } {
  const type = input.type;
  if (type !== 'subsonic' && type !== 'webdav') {
    return { valid: false, error: '仅支持 Navidrome (OpenSubsonic) 或 WebDAV 曲库' };
  }

  const rawUrl = String(input.baseUrl || '').trim();
  if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) {
    return { valid: false, error: '请填写有效的服务器地址' };
  }
  if (AUTHORITY_USERINFO_RE.test(rawUrl)) {
    return { valid: false, error: '服务器地址中不可内嵌用户名或密码，请在下方表单单独填写' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, error: '服务器地址格式不正确（示例：https://music.example.com）' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: '服务器地址中不可内嵌用户名或密码，请在下方表单单独填写' };
  }
  if (parsed.search || parsed.hash) {
    return { valid: false, error: '服务器基础地址不应包含查询参数（?）或锚点（#）' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return { valid: false, error: '仅支持 HTTPS（或局域网 RFC1918 HTTP）协议' };
  }

  // 同时提取原始主机名，防止 new URL() 把 2130706433 / 0177.0.0.1 等非规范数字 IP 静默改写
  const rawAuthority = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/?#]/)[0] || '';
  const rawHost = rawAuthority.replace(/:\d+$/, '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || !rawHost) {
    return { valid: false, error: '服务器地址缺少主机名' };
  }
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { valid: false, error: '安全限制：禁止填写本机回环或内部域名地址' };
  }
  if (host.includes(':')) {
    return { valid: false, error: '暂不支持 IPv6 字面量地址，请使用域名或 IPv4 地址' };
  }

  const rawLabels = rawHost.split('.').filter(Boolean);
  const looksNumericOrHex = rawLabels.length > 0 && rawLabels.every((l) => NUMERIC_OR_HEX_LABEL_RE.test(l));
  if (looksNumericOrHex || IPV4_RE.test(host)) {
    if (!CANONICAL_IPV4_RE.test(rawHost) || rawHost !== host || isBlockedIpv4Literal(host)) {
      return { valid: false, error: '安全限制：禁止访问回环、非规范 IP、链路本地或保留网段地址' };
    }
    const isLan = isRfc1918Ipv4Host(host);
    if (isLan && !input.allowLanHttp) {
      return { valid: false, error: '连接局域网内网地址需先勾选「允许局域网 HTTP / 内网访问」' };
    }
    if (!isLan && protocol === 'http:') {
      return { valid: false, error: '公网地址必须使用 HTTPS，禁止明文 HTTP' };
    }
  } else {
    const tld = rawLabels[rawLabels.length - 1] || '';
    if (rawLabels.length < 2 || !/[a-z]/i.test(tld)) {
      return { valid: false, error: '请填写完整的公网域名或局域网 IPv4 地址' };
    }
    if (protocol === 'http:' && !input.allowLanHttp) {
      return {
        valid: false,
        error: '公网默认仅支持 HTTPS；如需连接局域网 HTTP NAS，请勾选「允许局域网 HTTP」'
      };
    }
  }

  const username = String(input.username || '').trim();
  const password = String(input.password || '');
  if (type === 'subsonic') {
    if (!username) {
      return { valid: false, error: 'Navidrome / OpenSubsonic 必须填写用户名' };
    }
    const alreadyHasSecret = Boolean(editingExisting && input.hasSecret);
    if (!password && !alreadyHasSecret) {
      return { valid: false, error: '请填写 Navidrome 密码或 API 口令' };
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    valid: true,
    normalizedBaseUrl: `${parsed.origin}${cleanPath}`,
    normalizedRootPath: type === 'webdav' ? normalizeWebDavRootPath(input.rootPath) : '/'
  };
}

export function getLocalSelfHostedEndpoint(
  override?: SelfHostedEndpointOverride
): { baseUrl: string; token: string } | null {
  if (override?.baseUrl) {
    const clean = override.baseUrl.trim().replace(/\/+$/, '');
    if (!isValidLoopbackBaseUrl(clean)) return null;
    return { baseUrl: clean, token: String(override.token || '').trim() };
  }
  const win = (globalThis as any)?.window;
  const bridge = win?.AlgerAndroid;
  if (!bridge) return null;
  try {
    const platformFlag = String(win.__ALGER_PLATFORM__ || '').toLowerCase();
    const ua = String(win.navigator?.userAgent || (globalThis as any)?.navigator?.userAgent || '');
    const bridgePlatform =
      typeof bridge.getPlatform === 'function' ? String(bridge.getPlatform() || '').toLowerCase() : '';
    if (platformFlag === 'ios' || bridgePlatform === 'ios' || /AlgerIOS/i.test(ua)) {
      return null;
    }
    const rawCfg = typeof bridge.getServerConfig === 'function' ? bridge.getServerConfig() : '';
    if (!rawCfg) return null;
    const cfg = JSON.parse(rawCfg);
    const port = Number(cfg?.localPort) || 30488;
    const token = typeof cfg?.localToken === 'string' ? cfg.localToken.trim() : '';
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      token
    };
  } catch {
    return null;
  }
}

export function isSelfHostedLibrarySupported(override?: SelfHostedEndpointOverride): boolean {
  return getLocalSelfHostedEndpoint(override) !== null;
}

export function buildSelfHostedStreamUrl(
  baseUrl: string,
  token: string,
  serverId: string,
  itemId: string
): string {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!isValidLoopbackBaseUrl(cleanBase) || !serverId.trim() || !itemId.trim()) return '';
  const params = new URLSearchParams({
    serverId: serverId.trim(),
    item: itemId.trim()
  });
  if (token.trim()) {
    params.set('token', token.trim());
  }
  return `${cleanBase}/selfhosted/stream?${params.toString()}`;
}

export function buildSelfHostedCoverUrl(
  baseUrl: string,
  token: string,
  serverId: string,
  coverId: string
): string {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanCover = String(coverId || '').trim();
  if (!isValidLoopbackBaseUrl(cleanBase) || !serverId.trim() || !cleanCover) return '';
  const params = new URLSearchParams({
    serverId: serverId.trim(),
    coverId: cleanCover
  });
  if (token.trim()) {
    params.set('token', token.trim());
  }
  return `${cleanBase}/selfhosted/cover?${params.toString()}`;
}

export function resolveSelfHostedCoverUrl(
  song: Pick<SongResult, 'picUrl' | 'al' | 'selfHostedTrack'> | null | undefined,
  override?: SelfHostedEndpointOverride
): string {
  const existing = String(song?.picUrl || song?.al?.picUrl || '').trim();
  const isEphemeral = isEphemeralSelfHostedLoopbackUrl(existing);
  if (existing && !isEphemeral) {
    return existing;
  }
  const meta = song?.selfHostedTrack;
  if (!meta?.serverId || !meta?.coverId) return isEphemeral ? '' : existing;
  const endpoint = getLocalSelfHostedEndpoint(override);
  if (!endpoint) return '';
  return buildSelfHostedCoverUrl(endpoint.baseUrl, endpoint.token, meta.serverId, meta.coverId);
}

export function stableSelfHostedTrackHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function isSelfHostedSong(
  song: Pick<SongResult, 'id' | 'source' | 'selfHostedTrack'> | null | undefined
): boolean {
  if (!song) return false;
  if (song.source === 'selfhosted') return true;
  if (song.selfHostedTrack?.serverId && song.selfHostedTrack?.itemId) return true;
  return String(song.id ?? '').startsWith('sh_');
}

function formatSelfHostedQualityLabel(suffix: string, bitRateKbps: number): string {
  const ext = String(suffix || '').trim().toLowerCase();
  if (ext === 'flac') return 'FLAC';
  if (ext === 'wav') return 'WAV';
  if (bitRateKbps >= 300) return `${bitRateKbps}k`;
  if (bitRateKbps > 0) return `${bitRateKbps}k`;
  if (ext) return ext.toUpperCase();
  return '直连';
}

export function toSelfHostedSongResult(
  server: Pick<SelfHostedServerSummary, 'id' | 'name' | 'type'>,
  track: SelfHostedTrackItem,
  options?: { baseUrl?: string; token?: string; includeAuthInUrls?: boolean }
): SongResult {
  const includeAuth = options?.includeAuthInUrls !== false;
  const endpoint = includeAuth
    ? getLocalSelfHostedEndpoint({ baseUrl: options?.baseUrl, token: options?.token })
    : null;

  const streamUrl = endpoint
    ? buildSelfHostedStreamUrl(endpoint.baseUrl, endpoint.token, server.id, track.itemId)
    : '';
  const coverUrl =
    endpoint && track.coverId
      ? buildSelfHostedCoverUrl(endpoint.baseUrl, endpoint.token, server.id, track.coverId)
      : '';

  const artistName = String(track.artist || '').trim() || (server.type === 'subsonic' ? 'Navidrome' : 'WebDAV');
  const albumName = String(track.album || '').trim() || server.name;
  const durationMs = Math.max(0, Number(track.durationMs) || 0);
  const suffix = String(track.suffix || '').trim().toLowerCase();
  const bitRateKbps = Math.max(0, Number(track.bitRateKbps) || 0);

  return {
    id: `sh_${server.id}_${stableSelfHostedTrackHash(track.itemId)}`,
    name: String(track.title || '').trim() || '未命名音频',
    picUrl: coverUrl,
    ar: [{ id: 0, name: artistName }] as SongResult['ar'],
    al: { id: 0, name: albumName, picUrl: coverUrl } as SongResult['al'],
    count: 0,
    dt: durationMs,
    duration: durationMs,
    source: 'selfhosted',
    selfHostedTrack: {
      serverId: server.id,
      itemId: track.itemId,
      serverType: server.type,
      serverName: server.name,
      coverId: track.coverId || '',
      suffix,
      bitRateKbps
    },
    playMusicUrl: streamUrl || undefined,
    playbackMeta: {
      sourceCategory: 'custom',
      sourceLabel: server.type === 'subsonic' ? 'Navidrome' : 'WebDAV',
      qualityLabel: formatSelfHostedQualityLabel(suffix, bitRateKbps),
      bitrate: bitRateKbps > 0 ? bitRateKbps * 1000 : undefined,
      format: suffix || undefined,
      platform: server.type
    }
  };
}

/**
 * 播放或同步原生队列前，使用当前进程的回环端口与最新鉴权 Token 实时重建自托管音频/封面 URL，
 * 确保重启 App 后收藏/自定义歌单里的私有曲目依然可直接播放且本地存储不留存过期的会话 Token。
 */
export function refreshSelfHostedTrackUrls<T extends SongResult>(
  song: T,
  override?: SelfHostedEndpointOverride
): T {
  // 已离线下载到本地磁盘的曲目继续优先播放本地文件，不得覆盖回网络流
  if (song?.isDownloadedTrack || song?.playMusicUrl?.startsWith('local://')) {
    return song;
  }
  const meta = song?.selfHostedTrack;
  if (!meta?.serverId || !meta?.itemId) return song;
  const endpoint = getLocalSelfHostedEndpoint(override);
  if (!endpoint) return song;

  const freshStreamUrl = buildSelfHostedStreamUrl(
    endpoint.baseUrl,
    endpoint.token,
    meta.serverId,
    meta.itemId
  );
  const freshCoverUrl = meta.coverId
    ? buildSelfHostedCoverUrl(endpoint.baseUrl, endpoint.token, meta.serverId, meta.coverId)
    : isEphemeralSelfHostedLoopbackUrl(song.picUrl)
      ? ''
      : song.picUrl || '';

  return {
    ...song,
    source: 'selfhosted',
    playMusicUrl: freshStreamUrl || song.playMusicUrl,
    picUrl: freshCoverUrl,
    al: song.al ? { ...song.al, picUrl: freshCoverUrl } : song.al
  };
}

export function stripSelfHostedSessionTokensForStorage(tracks: SongResult[]): SongResult[] {
  return tracks.map((track) => {
    if (!isSelfHostedSong(track)) return track;
    return {
      ...track,
      playMusicUrl: undefined,
      picUrl: '',
      al: track.al ? { ...track.al, picUrl: '' } : track.al
    };
  });
}

async function requestLocalSelfHostedJson<T>(
  path: string,
  init: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; timeoutMs?: number } = {},
  override?: SelfHostedEndpointOverride
): Promise<{ status: number; data: T }> {
  const endpoint = getLocalSelfHostedEndpoint(override);
  if (!endpoint) {
    throw new Error('当前环境不支持手机内置自托管曲库服务（仅 Android 客户端支持）');
  }
  const fetchFn = override?.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('缺少网络请求实现');
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const externalSignal = override?.signal;
  const onExternalAbort = () => controller?.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller?.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = controller
    ? setTimeout(() => controller.abort(), init.timeoutMs ?? 15000)
    : null;

  try {
    const headers: Record<string, string> = {};
    if (endpoint.token) {
      headers['X-Alger-Token'] = endpoint.token;
    }
    const method = init.method || 'GET';
    let bodyStr: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      bodyStr = JSON.stringify(init.body || {});
    }

    const res = await fetchFn(`${endpoint.baseUrl}${path}`, {
      method,
      headers,
      body: bodyStr,
      signal: controller?.signal
    });
    const text = await res.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { code: res.status, message: text || `HTTP ${res.status}` };
    }
    return { status: res.status, data: parsed as T };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

export async function listSelfHostedServers(
  override?: SelfHostedEndpointOverride
): Promise<SelfHostedServerSummary[]> {
  const { data } = await requestLocalSelfHostedJson<{
    code?: number;
    servers?: SelfHostedServerSummary[];
  }>('/selfhosted/servers', { method: 'GET', timeoutMs: 8000 }, override);
  return Array.isArray(data?.servers) ? data.servers : [];
}

export async function saveSelfHostedServer(
  input: SelfHostedServerFormInput,
  override?: SelfHostedEndpointOverride
): Promise<{ ok: boolean; message: string; server?: SelfHostedServerSummary }> {
  const { status, data } = await requestLocalSelfHostedJson<{
    code?: number;
    message?: string;
    server?: SelfHostedServerSummary;
  }>(
    '/selfhosted/servers/save',
    {
      method: 'POST',
      timeoutMs: 10000,
      body: {
        ...(input.id ? { id: input.id } : {}),
        name: input.name.trim(),
        type: input.type,
        baseUrl: input.baseUrl.trim(),
        username: input.username.trim(),
        ...(input.password ? { password: input.password } : {}),
        rootPath: input.type === 'webdav' ? normalizeWebDavRootPath(input.rootPath) : '/',
        allowLanHttp: input.allowLanHttp ? 'true' : 'false'
      }
    },
    override
  );
  const ok = status >= 200 && status < 300 && data?.code === 200;
  return {
    ok,
    message: data?.message || (ok ? '保存成功' : '保存失败'),
    server: data?.server
  };
}

export async function deleteSelfHostedServer(
  id: string,
  override?: SelfHostedEndpointOverride
): Promise<{ ok: boolean; message: string }> {
  const { status, data } = await requestLocalSelfHostedJson<{ code?: number; message?: string }>(
    '/selfhosted/servers/delete',
    { method: 'POST', timeoutMs: 8000, body: { id } },
    override
  );
  const ok = status >= 200 && status < 300 && data?.code === 200;
  return { ok, message: data?.message || (ok ? '已删除' : '删除失败') };
}

export async function testSelfHostedServer(
  input: Partial<SelfHostedServerFormInput> & { id?: string },
  override?: SelfHostedEndpointOverride
): Promise<SelfHostedTestResult> {
  const { data } = await requestLocalSelfHostedJson<{
    code?: number;
    ok?: boolean;
    message?: string;
  }>(
    '/selfhosted/test',
    {
      method: 'POST',
      timeoutMs: 12000,
      body: {
        ...(input.id ? { id: input.id } : {}),
        ...(input.type ? { type: input.type } : {}),
        ...(input.baseUrl ? { baseUrl: input.baseUrl.trim() } : {}),
        ...(input.username !== undefined ? { username: input.username.trim() } : {}),
        ...(input.password ? { password: input.password } : {}),
        ...(input.rootPath ? { rootPath: normalizeWebDavRootPath(input.rootPath) } : {}),
        ...(input.allowLanHttp !== undefined
          ? { allowLanHttp: input.allowLanHttp ? 'true' : 'false' }
          : {})
      }
    },
    override
  );
  return {
    ok: Boolean(data?.ok),
    message: data?.message || (data?.ok ? '连接成功' : '连接失败')
  };
}

export async function browseSelfHostedLibrary(
  params: {
    serverId: string;
    path?: string;
    query?: string;
    playlistId?: string;
    albumId?: string;
    artistId?: string;
    view?: SelfHostedSubsonicView;
  },
  override?: SelfHostedEndpointOverride
): Promise<SelfHostedBrowseResponse> {
  const qs = new URLSearchParams({ serverId: params.serverId });
  if (params.path) qs.set('path', params.path);
  if (params.query?.trim()) qs.set('query', params.query.trim());
  if (params.playlistId?.trim()) qs.set('playlistId', params.playlistId.trim());
  if (params.albumId?.trim()) qs.set('albumId', params.albumId.trim());
  if (params.artistId?.trim()) qs.set('artistId', params.artistId.trim());
  if (params.view && params.view !== 'random') qs.set('view', params.view);

  const { status, data } = await requestLocalSelfHostedJson<
    SelfHostedBrowseResponse & { authError?: boolean }
  >(
    `/selfhosted/browse?${qs.toString()}`,
    { method: 'GET', timeoutMs: 15000 },
    override
  );
  if (status < 200 || status >= 300 || data?.code !== 200) {
    const err = new Error(data?.message || `读取曲库失败（HTTP ${status}）`) as Error & {
      authError?: boolean;
      statusCode?: number;
    };
    err.authError = Boolean(data?.authError || status === 401 || data?.code === 401);
    err.statusCode = status;
    throw err;
  }
  return {
    code: 200,
    serverId: data.serverId || params.serverId,
    serverType: data.serverType,
    currentPath: data.currentPath || '/',
    parentPath: data.parentPath ?? null,
    folders: Array.isArray(data.folders) ? data.folders : [],
    playlists: Array.isArray(data.playlists) ? data.playlists : [],
    albums: Array.isArray(data.albums) ? data.albums : [],
    artists: Array.isArray(data.artists) ? data.artists : [],
    tracks: Array.isArray(data.tracks) ? data.tracks : []
  };
}

export async function fetchSelfHostedLyric(
  params: {
    serverId?: string;
    itemId?: string;
    title?: string;
    artist?: string;
  },
  override?: SelfHostedEndpointOverride
): Promise<SelfHostedLyricResponse> {
  const qs = new URLSearchParams();
  if (params.serverId?.trim()) qs.set('serverId', params.serverId.trim());
  if (params.itemId?.trim()) qs.set('itemId', params.itemId.trim());
  if (params.title?.trim()) qs.set('title', params.title.trim());
  if (params.artist?.trim()) qs.set('artist', params.artist.trim());

  const { data } = await requestLocalSelfHostedJson<SelfHostedLyricResponse>(
    `/selfhosted/lyric?${qs.toString()}`,
    { method: 'GET', timeoutMs: 10000 },
    override
  );
  return {
    code: Number(data?.code) || 200,
    source: data?.source || 'none',
    lrc: { lyric: String(data?.lrc?.lyric || '') },
    tlyric: { lyric: String(data?.tlyric?.lyric || '') }
  };
}

/**
 * 构造原生离线下载载荷（URL 不携带临时会话 token，由原生 NativeDownloadManager 附带 X-Alger-Token 鉴权头）
 */
export function buildSelfHostedDownloadPayload(
  server: Pick<SelfHostedServerSummary, 'id' | 'name' | 'type'>,
  track: SelfHostedTrackItem,
  override?: SelfHostedEndpointOverride
): {
  url: string;
  filename: string;
  type: string;
  songInfo: Record<string, unknown>;
} | null {
  const endpoint = getLocalSelfHostedEndpoint(override);
  if (!endpoint || !server.id.trim() || !track.itemId.trim()) return null;
  const streamUrl = buildSelfHostedStreamUrl(endpoint.baseUrl, '', server.id, track.itemId);
  if (!streamUrl) return null;

  const song = toSelfHostedSongResult(server, track, { includeAuthInUrls: false });
  const artistText = song.ar?.map((a) => a.name).filter(Boolean).join(' & ') || '';
  const cleanTitle = song.name.trim() || '未命名音频';
  const filename = artistText && artistText !== 'Navidrome' && artistText !== 'WebDAV'
    ? `${artistText} - ${cleanTitle}`
    : cleanTitle;
  const suffix = String(track.suffix || '').trim().toLowerCase() || 'mp3';

  return {
    url: streamUrl,
    filename,
    type: suffix,
    songInfo: {
      id: song.id,
      name: cleanTitle,
      picUrl: '',
      ar: song.ar,
      al: song.al,
      dt: song.dt || 0,
      source: 'selfhosted',
      selfHostedTrack: song.selfHostedTrack
    }
  };
}
