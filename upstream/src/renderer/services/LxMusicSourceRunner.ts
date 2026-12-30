/**
 * 落雪音乐 (LX Music) 音源脚本执行器
 *
 * 核心职责：
 * 1. 解析脚本元信息
 * 2. 在 Worker 隔离环境执行用户脚本
 * 3. 模拟 globalThis.lx API
 * 4. 处理初始化和音乐解析请求
 */

import type {
  LxInitedData,
  LxLyricResult,
  LxMusicInfo,
  LxQuality,
  LxScriptInfo,
  LxSourceConfig,
  LxSourceKey
} from '@/types/lxMusic';

type WorkerInitializeMessage = {
  type: 'initialize';
  script: string;
  scriptInfo: LxScriptInfo;
};

type WorkerInvokeMessage = {
  type: 'invoke-request';
  callId: string;
  payload: any;
};

type WorkerHttpResponseMessage = {
  type: 'http-response';
  requestId: string;
  response: any;
  body: any;
  error?: string;
};

type RunnerToWorkerMessage =
  | WorkerInitializeMessage
  | WorkerInvokeMessage
  | WorkerHttpResponseMessage;

type WorkerInitializedMessage = {
  type: 'initialized';
  data: LxInitedData;
};

type WorkerScriptErrorMessage = {
  type: 'script-error';
  message: string;
};

type WorkerInvokeResultMessage = {
  type: 'invoke-result';
  callId: string;
  result: any;
};

type WorkerInvokeErrorMessage = {
  type: 'invoke-error';
  callId: string;
  message: string;
};

type WorkerHttpRequestMessage = {
  type: 'http-request';
  requestId: string;
  callId?: string;
  url: string;
  options: any;
};

type WorkerLogMessage = {
  type: 'log';
  level: 'log' | 'warn' | 'error' | 'info';
  args: any[];
};

type WorkerExecYieldedMessage = {
  type: 'exec-yielded';
  phase: LxWebExecGuardPhase;
  callId?: string;
  requestId?: string;
};

type WorkerToRunnerMessage =
  | WorkerInitializedMessage
  | WorkerScriptErrorMessage
  | WorkerInvokeResultMessage
  | WorkerInvokeErrorMessage
  | WorkerHttpRequestMessage
  | WorkerLogMessage
  | WorkerExecYieldedMessage;

export const LX_WEB_EXEC_GUARD_STORAGE_KEY = 'xiaopang_lx_web_exec_guard_v1';

const createWebPageSessionId = (): string => {
  const rand = Math.random().toString(36).slice(2, 10);
  return `lx_page_${Date.now().toString(36)}_${rand}`;
};

export const LX_WEB_PAGE_SESSION_ID = createWebPageSessionId();
let lxRunnerInstanceSeq = 0;

export type LxWebExecGuardPhase = 'init' | 'invoke' | 'http-callback';

export interface LxWebExecGuardMarker {
  scriptId?: string;
  scriptName: string;
  scriptHash: string;
  phase: LxWebExecGuardPhase;
  startedAt: number;
  pageSessionId?: string;
  runnerInstanceId?: string;
}

export interface LxWebGuardStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface LxCrashGuardConsumeResult {
  disabled: boolean;
  marker: LxWebExecGuardMarker | null;
  disabledScriptId: string | null;
  disabledScriptName: string | null;
  userMessage: string | null;
}

export type LxWebCrashGuardHandler = (
  marker: LxWebExecGuardMarker
) => { userMessage?: string; disabled?: boolean } | void;

export interface LxRunnerOptions {
  scriptId?: string;
  scriptName?: string;
  enableWebExecGuard?: boolean;
  storage?: LxWebGuardStorage | null;
  pageSessionId?: string;
  initTimeoutMs?: number;
  onCrashGuardDisable?: LxWebCrashGuardHandler;
}

let registeredWebCrashGuardHandler: LxWebCrashGuardHandler | null = null;

export const registerLxWebCrashGuardHandler = (handler: LxWebCrashGuardHandler | null): void => {
  registeredWebCrashGuardHandler = handler;
};

export const computeLxScriptHash = (script: string): string => {
  const text = String(script || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${text.length}`;
};

const resolveDefaultGuardStorage = (
  explicitStorage?: LxWebGuardStorage | null
): LxWebGuardStorage | null => {
  if (explicitStorage !== undefined) return explicitStorage;
  try {
    const ls = (globalThis as { localStorage?: LxWebGuardStorage })?.localStorage;
    if (
      ls &&
      typeof ls.getItem === 'function' &&
      typeof ls.setItem === 'function' &&
      typeof ls.removeItem === 'function'
    ) {
      return ls;
    }
  } catch {
    // localStorage 不可用时忽略
  }
  return null;
};

export const readLxWebExecGuard = (
  storage?: LxWebGuardStorage | null
): LxWebExecGuardMarker | null => {
  const target = resolveDefaultGuardStorage(storage);
  if (!target) return null;
  try {
    const raw = target.getItem(LX_WEB_EXEC_GUARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      scriptId: typeof parsed.scriptId === 'string' && parsed.scriptId ? parsed.scriptId : undefined,
      scriptName:
        typeof parsed.scriptName === 'string' && parsed.scriptName
          ? parsed.scriptName
          : '未知落雪音源',
      scriptHash: typeof parsed.scriptHash === 'string' ? parsed.scriptHash : '',
      phase:
        parsed.phase === 'init' || parsed.phase === 'invoke' || parsed.phase === 'http-callback'
          ? parsed.phase
          : 'init',
      startedAt:
        typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
          ? parsed.startedAt
          : 0,
      pageSessionId:
        typeof parsed.pageSessionId === 'string' && parsed.pageSessionId
          ? parsed.pageSessionId
          : undefined,
      runnerInstanceId:
        typeof parsed.runnerInstanceId === 'string' && parsed.runnerInstanceId
          ? parsed.runnerInstanceId
          : undefined
    };
  } catch {
    return null;
  }
};

/**
 * 只有上一页面会话遗留（或缺少 pageSessionId 的旧版历史）哨兵才判定为卡死遗留；
 * 当前同一页面会话内的并发执行或超时前在途请求不得误判停用。
 */
export const isResidualWebCrashGuardMarker = (
  marker: LxWebExecGuardMarker | null | undefined,
  currentPageSessionId: string = LX_WEB_PAGE_SESSION_ID
): boolean => {
  if (!marker) return false;
  if (!marker.pageSessionId) {
    return true;
  }
  return marker.pageSessionId !== currentPageSessionId;
};

export const clearLxWebExecGuardIfOwned = (
  owner: { pageSessionId?: string; runnerInstanceId?: string },
  storage?: LxWebGuardStorage | null
): boolean => {
  const marker = readLxWebExecGuard(storage);
  if (!marker) return false;
  const sameSession =
    !owner.pageSessionId || !marker.pageSessionId || marker.pageSessionId === owner.pageSessionId;
  const sameRunner =
    !owner.runnerInstanceId ||
    !marker.runnerInstanceId ||
    marker.runnerInstanceId === owner.runnerInstanceId;
  if (sameSession && sameRunner) {
    clearLxWebExecGuard(storage);
    return true;
  }
  return false;
};

export const writeLxWebExecGuard = (
  marker: LxWebExecGuardMarker,
  storage?: LxWebGuardStorage | null
): boolean => {
  const target = resolveDefaultGuardStorage(storage);
  if (!target) return false;
  try {
    target.setItem(LX_WEB_EXEC_GUARD_STORAGE_KEY, JSON.stringify(marker));
    return true;
  } catch {
    return false;
  }
};

export const clearLxWebExecGuard = (storage?: LxWebGuardStorage | null): void => {
  const target = resolveDefaultGuardStorage(storage);
  if (!target) return;
  try {
    target.removeItem(LX_WEB_EXEC_GUARD_STORAGE_KEY);
  } catch {
    // 忽略清理异常
  }
};

export interface ConsumeCrashedWebLxSourceParams {
  storage?: LxWebGuardStorage | null;
  currentPageSessionId?: string;
  lxMusicScripts?: Array<{
    id?: string;
    name?: string;
    script?: string;
    enabled?: boolean;
    [key: string]: any;
  }>;
  activeLxMusicApiId?: string | null;
  enabledMusicSources?: string[];
  applySettings?: (patch: {
    lxMusicScripts: Array<{
      id?: string;
      name?: string;
      script?: string;
      enabled?: boolean;
      [key: string]: any;
    }>;
    activeLxMusicApiId: string | null;
    enabledMusicSources?: string[];
  }) => void;
}

/**
 * 在 Web / PWA 启动或初始化前检查并消费残留的落雪音源死循环哨兵，
 * 若发现上次执行未交还控制权，则自动停用对应音源并清理激活状态。
 */
export const consumeCrashedWebLxSourceAndDisable = (
  params: ConsumeCrashedWebLxSourceParams = {}
): LxCrashGuardConsumeResult => {
  const marker = readLxWebExecGuard(params.storage);
  const currentPageSessionId = params.currentPageSessionId || LX_WEB_PAGE_SESSION_ID;
  if (!marker || !isResidualWebCrashGuardMarker(marker, currentPageSessionId)) {
    return {
      disabled: false,
      marker: null,
      disabledScriptId: null,
      disabledScriptName: null,
      userMessage: null
    };
  }

  clearLxWebExecGuard(params.storage);

  const scripts = Array.isArray(params.lxMusicScripts) ? params.lxMusicScripts : [];
  const matches: { id?: string; name?: string }[] = [];
  const nextScripts = scripts.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const matchesById = Boolean(marker.scriptId && item.id === marker.scriptId);
    const matchesByHash = Boolean(
      marker.scriptHash &&
        typeof item.script === 'string' &&
        computeLxScriptHash(item.script) === marker.scriptHash
    );
    const matchesActive = Boolean(
      !marker.scriptId && params.activeLxMusicApiId && item.id === params.activeLxMusicApiId
    );
    if (matchesById || matchesByHash || matchesActive) {
      matches.push(item);
      return {
        ...item,
        enabled: false
      };
    }
    return item;
  });

  const [matchedScript] = matches;
  const disabledScriptId = matchedScript?.id || marker.scriptId || null;
  const disabledScriptName = matchedScript?.name || marker.scriptName || '自定义落雪音源';
  const shouldClearActive =
    !params.activeLxMusicApiId ||
    params.activeLxMusicApiId === disabledScriptId ||
    nextScripts.some(
      (item) => item && item.id === params.activeLxMusicApiId && item.enabled === false
    );

  const nextActiveId = shouldClearActive ? null : params.activeLxMusicApiId ?? null;
  const nextEnabledSources = Array.isArray(params.enabledMusicSources)
    ? params.enabledMusicSources.filter((src) => !(src === 'lxMusic' && nextActiveId === null))
    : undefined;

  if (typeof params.applySettings === 'function') {
    const patch: {
      lxMusicScripts: typeof nextScripts;
      activeLxMusicApiId: string | null;
      enabledMusicSources?: string[];
    } = {
      lxMusicScripts: nextScripts,
      activeLxMusicApiId: nextActiveId
    };
    if (nextEnabledSources !== undefined) {
      patch.enabledMusicSources = nextEnabledSources;
    }
    params.applySettings(patch);
  }

  const userMessage = `检测到落雪音源「${disabledScriptName}」上次执行疑似死循环或异常卡死页面，已自动停用。请检查或更换脚本后再启用。`;

  return {
    disabled: true,
    marker,
    disabledScriptId,
    disabledScriptName,
    userMessage
  };
};

type PendingInvocation = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
};

const LOCAL_SERVER_DEFAULT_PORT = '30488';

const parseIpv4Octets = (host: string): [number, number, number, number] | null => {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  const nums = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
};

const isBlockedIpv4 = ([b0, b1, b2]: [number, number, number, number]): boolean => {
  if (b0 === 0) return true; // 0.0.0.0/8
  if (b0 === 10) return true; // 10.0.0.0/8
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true; // 100.64.0.0/10 CGNAT
  if (b0 === 127) return true; // 127.0.0.0/8 loopback
  if (b0 === 169 && b1 === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true; // 172.16.0.0/12
  if (b0 === 192 && b1 === 0 && b2 === 0) return true; // 192.0.0.0/24 IETF protocol
  if (b0 === 192 && b1 === 168) return true; // 192.168.0.0/16
  if (b0 >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
};

const parseIpv6Hextets = (rawAddr: string): number[] | null => {
  const addr = rawAddr.split('%')[0].toLowerCase();
  if (!addr) return null;
  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segStr: string, allowEmbeddedIpv4: boolean): number[] | null => {
    if (!segStr) return [];
    const parts = segStr.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) return null;
      if (part.includes('.')) {
        if (!allowEmbeddedIpv4 || i !== parts.length - 1) return null;
        const v4 = parseIpv4Octets(part);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0], false);
  const tail = parseSegmentList(doubleColonParts[1], true);
  if (!head || !tail) return null;
  const zeroFill = 8 - (head.length + tail.length);
  if (zeroFill < 1) return null;
  return [...head, ...new Array<number>(zeroFill).fill(0), ...tail];
};

const isBlockedIpv6 = (host: string): boolean => {
  const h = parseIpv6Hextets(host);
  if (!h) return true; // 格式异常按 fail-closed 拦截

  const allZero = h.every((v) => v === 0);
  if (allZero) return true; // ::

  const isLoopback = h.slice(0, 7).every((v) => v === 0) && h[7] === 1;
  if (isLoopback) return true; // ::1

  const isV4Mapped = h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff;
  if (isV4Mapped) {
    const v4: [number, number, number, number] = [
      (h[6] >> 8) & 0xff,
      h[6] & 0xff,
      (h[7] >> 8) & 0xff,
      h[7] & 0xff
    ];
    return isBlockedIpv4(v4);
  }

  // IPv4-compatible ::/96 & SIIT ::ffff:0:0:0/96
  if (h.slice(0, 6).every((v) => v === 0)) return true;
  if (h.slice(0, 4).every((v) => v === 0) && h[4] === 0xffff && h[5] === 0) return true;
  // Discard-Only 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((v) => v === 0)) return true;
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
  // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true;
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 6to4 2002::/16
  if (h[0] === 0x2002) return true;

  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
};

const getLocalServerPorts = (): Set<string> => {
  const ports = new Set<string>([LOCAL_SERVER_DEFAULT_PORT]);
  if (typeof window !== 'undefined') {
    try {
      const cfgRaw = (window as any).AlgerAndroid?.getServerConfig?.();
      if (typeof cfgRaw === 'string' && cfgRaw.trim()) {
        const cfg = JSON.parse(cfgRaw);
        const p = Number(cfg?.localPort);
        if (Number.isInteger(p) && p > 0 && p <= 65535) {
          ports.add(String(p));
        }
      }
    } catch {
      // ignore
    }
    if (window.location?.port) {
      ports.add(String(window.location.port));
    }
  }
  return ports;
};

/**
 * 校验第三方 LX 音源脚本发起的网络请求 URL：
 * 仅放行公网 HTTP(S) 音源请求，严禁探测本机服务、内网/链路本地网段及云同步后端域名
 */
export const assertSafeLxRequestUrl = (rawUrl: string): string => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Blocked empty LX HTTP request URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Blocked malformed LX HTTP request URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked disallowed LX protocol: ${parsed.protocol}`);
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const bareHost =
    normalizedHost.startsWith('[') && normalizedHost.endsWith(']')
      ? normalizedHost.slice(1, -1)
      : normalizedHost;

  if (!bareHost) {
    throw new Error('Blocked LX request with empty host');
  }

  if (
    bareHost === 'localhost' ||
    bareHost.endsWith('.localhost') ||
    bareHost === 'supabase.co' ||
    bareHost.endsWith('.supabase.co') ||
    bareHost === 'github.com' ||
    bareHost.endsWith('.github.com') ||
    bareHost === 'gist.githubusercontent.com' ||
    bareHost === 'jianguoyun.com' ||
    bareHost.endsWith('.jianguoyun.com') ||
    bareHost === 'netlify.app' ||
    bareHost.endsWith('.netlify.app') ||
    bareHost === 'appassets.androidplatform.net' ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal')
  ) {
    throw new Error(`Blocked restricted LX host: ${bareHost}`);
  }

  const ipv4 = parseIpv4Octets(bareHost);
  if (ipv4 && isBlockedIpv4(ipv4)) {
    throw new Error(`Blocked private/loopback IPv4 LX host: ${bareHost}`);
  }

  if (bareHost.includes(':') && isBlockedIpv6(bareHost)) {
    throw new Error(`Blocked private/loopback IPv6 LX host: ${bareHost}`);
  }

  const explicitPort = parsed.port;
  if (explicitPort === LOCAL_SERVER_DEFAULT_PORT) {
    throw new Error(`Blocked local server port in LX request: ${LOCAL_SERVER_DEFAULT_PORT}`);
  }

  if (typeof window !== 'undefined' && window.location?.hostname) {
    const appHost = window.location.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const localPorts = getLocalServerPorts();
    if (
      bareHost === appHost &&
      ((explicitPort && localPorts.has(explicitPort)) ||
        (window.location.protocol === 'http:' && (bareHost === '127.0.0.1' || bareHost === 'localhost')))
    ) {
      throw new Error(`Blocked same-origin local service target in LX request: ${bareHost}`);
    }
  }

  return parsed.toString();
};

/**
 * 安全解析可能返回 API 端点的落雪音频地址：
 * - 入口、Redirect Location 与 JSON 提取出的真实音频地址均强制经过 assertSafeLxRequestUrl 校验
 * - 强制 credentials: 'omit' 与 redirect: 'manual' 逐跳校验，阻断内网/回环/云元数据 SSRF
 */
export const resolveSafeLxAudioUrl = async (
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  maxRedirects = 3
): Promise<string> => {
  const initialSafeUrl = assertSafeLxRequestUrl(rawUrl);
  const isApiEndpoint =
    initialSafeUrl.includes('/api/') ||
    (initialSafeUrl.includes('?') && initialSafeUrl.includes('type=url'));

  if (!isApiEndpoint) {
    return initialSafeUrl;
  }

  try {
    const headResp = await fetchImpl(initialSafeUrl, {
      method: 'HEAD',
      redirect: 'manual',
      credentials: 'omit'
    });

    if (headResp.status >= 300 && headResp.status < 400) {
      const location = headResp.headers.get('Location')?.trim();
      if (location) {
        const resolved = new URL(location, initialSafeUrl).toString();
        return assertSafeLxRequestUrl(resolved);
      }
    }

    let currentUrl = initialSafeUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const getResp = await fetchImpl(currentUrl, {
        redirect: 'manual',
        credentials: 'omit'
      });

      if (getResp.status >= 300 && getResp.status < 400) {
        const location = getResp.headers.get('Location')?.trim();
        if (!location) break;
        if (hop >= maxRedirects) {
          throw new Error(`Blocked LX redirect loop exceeding ${maxRedirects} hops`);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = assertSafeLxRequestUrl(nextUrl);
        continue;
      }

      const contentType = getResp.headers.get('Content-Type') || '';
      if (contentType.includes('audio/') || contentType.includes('application/octet-stream')) {
        return assertSafeLxRequestUrl(getResp.url || currentUrl);
      }

      if (contentType.includes('application/json') || contentType.includes('text/json')) {
        const json = await getResp.json();
        const audioUrl = json?.url || json?.data?.url || json?.audio_url || json?.link || json?.src;
        if (audioUrl && typeof audioUrl === 'string') {
          const resolvedAudio = new URL(audioUrl, currentUrl).toString();
          return assertSafeLxRequestUrl(resolvedAudio);
        }
      }

      return currentUrl;
    }

    return currentUrl;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Blocked')) {
      throw error;
    }
    return initialSafeUrl;
  }
};

/**
 * 解析脚本头部注释中的元信息
 */
export const parseScriptInfo = (script: string): LxScriptInfo => {
  const info: LxScriptInfo = {
    name: '未知音源',
    rawScript: script
  };

  const headerMatch = script.match(/^\/\*+[\s\S]*?\*\//);
  if (!headerMatch) {
    console.warn('[parseScriptInfo] 未找到脚本头部注释块');
    return info;
  }

  const header = headerMatch[0];

  const nameMatch = header.match(/@name\s+(.+?)(?:\r?\n|\*\/)/);
  if (nameMatch) {
    info.name = nameMatch[1].trim().replace(/^\*\s*/, '');
  } else {
    console.warn('[parseScriptInfo] 未找到 @name 标签');
  }

  const descMatch = header.match(/@description\s+(.+?)(?:\r?\n|\*\/)/);
  if (descMatch) {
    info.description = descMatch[1].trim().replace(/^\*\s*/, '');
  }

  const versionMatch = header.match(/@version\s+(.+?)(?:\r?\n|\*\/)/);
  if (versionMatch) {
    info.version = versionMatch[1].trim().replace(/^\*\s*/, '');
  }

  const authorMatch = header.match(/@author\s+(.+?)(?:\r?\n|\*\/)/);
  if (authorMatch) {
    info.author = authorMatch[1].trim().replace(/^\*\s*/, '');
  }

  const homepageMatch = header.match(/@homepage\s+(.+?)(?:\r?\n|\*\/)/);
  if (homepageMatch) {
    info.homepage = homepageMatch[1].trim().replace(/^\*\s*/, '');
  }

  return info;
};

/**
 * 落雪音源脚本执行器
 * - 原生端（Android / iOS）：通过 Dedicated Worker 隔离执行，Worker 线程独立于 UI 主线程
 * - Web / PWA：使用同线程 opaque 独立源沙箱 iframe，无法在同步死循环时靠页面定时器超时恢复，
 *   因此配合 localStorage 执行哨兵在重开/刷新页面后自动停用卡死音源
 */
export class LxMusicSourceRunner {
  private script: string;
  private scriptInfo: LxScriptInfo;
  private sources: Partial<Record<LxSourceKey, LxSourceConfig>> = {};
  private initialized = false;
  private initPromise: Promise<LxInitedData> | null = null;

  private worker: Worker | null = null;
  private pendingInvocations = new Map<string, PendingInvocation>();
  private invocationFallbackUrls = new Map<string, string>();
  private pendingHttpCancels = new Map<string, () => void>();
  private callSequence = 0;

  private initResolver: ((data: LxInitedData) => void) | null = null;
  private initRejecter: ((error: Error) => void) | null = null;
  private initTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private readonly workerFactory?: () => Worker;
  private readonly scriptId?: string;
  private readonly scriptName: string;
  private readonly scriptHash: string;
  private readonly explicitEnableWebExecGuard?: boolean;
  private readonly guardStorage?: LxWebGuardStorage | null;
  private readonly pageSessionId: string;
  private readonly runnerInstanceId: string;
  private readonly initTimeoutMs: number;
  private readonly onCrashGuardDisable?: LxWebCrashGuardHandler;
  private pendingWebExecKeys = new Set<string>();

  constructor(script: string, workerFactory?: () => Worker, options: LxRunnerOptions = {}) {
    this.script = script;
    this.scriptInfo = parseScriptInfo(script);
    this.workerFactory = workerFactory;
    this.scriptId = options.scriptId;
    this.scriptName = options.scriptName || this.scriptInfo.name || '未命名落雪音源';
    this.scriptHash = computeLxScriptHash(script);
    this.explicitEnableWebExecGuard = options.enableWebExecGuard;
    this.guardStorage = options.storage;
    this.pageSessionId = options.pageSessionId || LX_WEB_PAGE_SESSION_ID;
    this.runnerInstanceId = `runner_${++lxRunnerInstanceSeq}_${Math.random().toString(36).slice(2, 8)}`;
    this.initTimeoutMs =
      typeof options.initTimeoutMs === 'number' && options.initTimeoutMs > 0
        ? options.initTimeoutMs
        : 10000;
    this.onCrashGuardDisable = options.onCrashGuardDisable;
  }

  /**
   * 获取脚本信息
   */
  getScriptInfo(): LxScriptInfo {
    return this.scriptInfo;
  }

  /**
   * 获取支持的音源列表
   */
  getSources(): Partial<Record<LxSourceKey, LxSourceConfig>> {
    return this.sources;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker) {
      return this.worker;
    }

    let worker: Worker;
    if (this.workerFactory) {
      worker = this.workerFactory();
    } else {
      const { createLxSandboxTransport } = await import('./lxSandboxTransport');
      worker = createLxSandboxTransport();
    }

    worker.onmessage = (event: MessageEvent<WorkerToRunnerMessage>) => {
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event) => {
      const message = event.message || '脚本 Worker 运行错误';
      console.error('[LxMusicRunner] Worker error:', message);
      this.rejectInitialization(new Error(message));
      this.rejectAllInvocations(new Error(message));
    };

    this.worker = worker;
    return worker;
  }

  private clearInitState() {
    this.initResolver = null;
    this.initRejecter = null;
    if (this.initTimeoutId) {
      clearTimeout(this.initTimeoutId);
      this.initTimeoutId = null;
    }
  }

  private rejectInitialization(error: Error) {
    if (this.initRejecter) {
      this.initRejecter(error);
    }
    this.clearInitState();
    this.initPromise = null;
  }

  private resolveInitialization(data: LxInitedData) {
    if (this.initResolver) {
      this.initResolver(data);
    }
    this.clearInitState();
  }

  private rejectAllInvocations(error: Error) {
    this.pendingInvocations.forEach((pending) => {
      clearTimeout(pending.timeoutId);
      pending.reject(error);
    });
    this.pendingInvocations.clear();
  }

  private settleInvocationResult(callId: string, result: any) {
    const pending = this.pendingInvocations.get(callId);
    if (!pending) return;
    clearTimeout(pending.timeoutId);
    this.pendingInvocations.delete(callId);
    pending.resolve(result);
  }

  private settleInvocationError(callId: string, message: string) {
    const pending = this.pendingInvocations.get(callId);
    if (!pending) return;
    clearTimeout(pending.timeoutId);
    this.pendingInvocations.delete(callId);
    pending.reject(new Error(message));
  }

  private isWebExecGuardActive(): boolean {
    if (this.explicitEnableWebExecGuard === false) {
      return false;
    }
    const storage = resolveDefaultGuardStorage(this.guardStorage);
    if (!storage) {
      return false;
    }
    if (this.explicitEnableWebExecGuard === true) {
      return true;
    }
    return Boolean((this.worker as { __isWebOpaqueIframeSandbox?: boolean } | null)?.__isWebOpaqueIframeSandbox);
  }

  private abortWithCrashGuard(marker: LxWebExecGuardMarker): never {
    const handler = this.onCrashGuardDisable || registeredWebCrashGuardHandler;
    let handlerMessage: string | undefined;
    if (typeof handler === 'function') {
      try {
        const res = handler(marker);
        if (res && typeof res.userMessage === 'string' && res.userMessage) {
          handlerMessage = res.userMessage;
        }
      } catch (err) {
        console.error('[LxMusicRunner] 停用异常落雪音源回调失败:', err);
      }
    }
    clearLxWebExecGuard(this.guardStorage);
    const fallbackMessage = `检测到落雪音源「${marker.scriptName || this.scriptName}」上次执行疑似死循环或异常卡死，已自动停用`;
    const finalMessage =
      handlerMessage && /死循环|已自动停用/.test(handlerMessage)
        ? handlerMessage
        : handlerMessage
          ? `${fallbackMessage}（${handlerMessage}）`
          : fallbackMessage;
    throw new Error(finalMessage);
  }

  private clearOwnWebExecGuard() {
    if (!this.isWebExecGuardActive()) {
      return;
    }
    clearLxWebExecGuardIfOwned(
      {
        pageSessionId: this.pageSessionId,
        runnerInstanceId: this.runnerInstanceId
      },
      this.guardStorage
    );
  }

  private markWebExecYielded(execKey?: string) {
    if (!this.isWebExecGuardActive()) {
      return;
    }
    if (execKey) {
      this.pendingWebExecKeys.delete(execKey);
    } else if (this.pendingWebExecKeys.size <= 1) {
      this.pendingWebExecKeys.clear();
    }
    if (this.pendingWebExecKeys.size === 0) {
      this.clearOwnWebExecGuard();
    }
  }

  private postToWorker(message: RunnerToWorkerMessage) {
    if (!this.worker) {
      throw new Error('脚本 Worker 尚未就绪');
    }
    if (this.isWebExecGuardActive()) {
      const phase: LxWebExecGuardPhase =
        message.type === 'initialize'
          ? 'init'
          : message.type === 'invoke-request'
            ? 'invoke'
            : 'http-callback';
      const execKey =
        message.type === 'initialize'
          ? 'init'
          : message.type === 'invoke-request'
            ? `invoke:${message.callId}`
            : `http:${message.requestId}`;
      this.pendingWebExecKeys.add(execKey);
      writeLxWebExecGuard(
        {
          scriptId: this.scriptId,
          scriptName: this.scriptName,
          scriptHash: this.scriptHash,
          phase,
          startedAt: Date.now(),
          pageSessionId: this.pageSessionId,
          runnerInstanceId: this.runnerInstanceId
        },
        this.guardStorage
      );
    }
    this.worker.postMessage(message);
  }

  private handleWorkerMessage(message: WorkerToRunnerMessage) {
    switch (message.type) {
      case 'exec-yielded': {
        const execKey =
          message.phase === 'init'
            ? 'init'
            : message.phase === 'invoke' && message.callId
              ? `invoke:${message.callId}`
              : message.phase === 'http-callback' && message.requestId
                ? `http:${message.requestId}`
                : undefined;
        this.markWebExecYielded(execKey);
        break;
      }

      case 'initialized':
        this.markWebExecYielded('init');
        this.sources = message.data.sources;
        this.initialized = true;
        console.log('[LxMusicRunner] 初始化成功:', message.data.sources);
        this.resolveInitialization(message.data);
        break;

      case 'script-error':
        this.markWebExecYielded('init');
        console.error('[LxMusicRunner] 脚本初始化失败:', message.message);
        this.rejectInitialization(new Error(message.message));
        break;

      case 'http-request':
        this.handleWorkerHttpRequest(message);
        break;

      case 'invoke-result':
        this.markWebExecYielded(`invoke:${message.callId}`);
        this.settleInvocationResult(message.callId, message.result);
        break;

      case 'invoke-error':
        this.markWebExecYielded(`invoke:${message.callId}`);
        this.settleInvocationError(message.callId, message.message);
        break;

      case 'log':
        if (message.level === 'error') {
          console.error('[LxScript]', ...message.args);
        } else if (message.level === 'warn') {
          console.warn('[LxScript]', ...message.args);
        } else if (message.level === 'info') {
          console.info('[LxScript]', ...message.args);
        } else {
          console.log('[LxScript]', ...message.args);
        }
        break;

      default:
        break;
    }
  }

  private handleWorkerHttpRequest(message: WorkerHttpRequestMessage) {
    const ownerCallId = message.callId;
    const cancel = this.handleHttpRequest(
      message.url,
      message.options,
      (error: Error | null, response: any, body: any) => {
        this.pendingHttpCancels.delete(message.requestId);

        if (
          ownerCallId &&
          this.pendingInvocations.has(ownerCallId) &&
          body &&
          typeof body.url === 'string' &&
          body.url.trim()
        ) {
          this.invocationFallbackUrls.set(ownerCallId, body.url.trim());
        }

        this.postToWorker({
          type: 'http-response',
          requestId: message.requestId,
          response,
          body,
          error: error?.message
        });
      }
    );

    this.pendingHttpCancels.set(message.requestId, cancel);
  }

  private terminateWorker(error: Error) {
    this.pendingHttpCancels.forEach((cancel) => {
      try {
        cancel();
      } catch {
        // ignore
      }
    });
    this.pendingHttpCancels.clear();
    this.invocationFallbackUrls.clear();
    this.pendingWebExecKeys.clear();
    // 能够运行到这里说明宿主事件循环未被死循环卡死，清理本实例自身的在途标记
    this.clearOwnWebExecGuard();

    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.initialized = false;
    this.initPromise = null;
    this.rejectAllInvocations(error);
  }

  private async invokeRequestWithFallback(
    payload: any,
    timeoutMs = 20000
  ): Promise<{ result: any; fallbackUrl: string | null }> {
    if (!this.initialized) {
      throw new Error('脚本尚未初始化');
    }

    const callId = `call_${Date.now()}_${this.callSequence++}`;
    try {
      const result = await new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          this.pendingInvocations.delete(callId);
          const timeoutErr = new Error('脚本请求超时');
          this.terminateWorker(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);

        this.pendingInvocations.set(callId, {
          resolve,
          reject,
          timeoutId
        });

        this.postToWorker({
          type: 'invoke-request',
          callId,
          payload
        });
      });

      const fallbackUrl = this.invocationFallbackUrls.get(callId) || null;
      return { result, fallbackUrl };
    } finally {
      this.invocationFallbackUrls.delete(callId);
    }
  }

  private async invokeRequest(payload: any, timeoutMs = 20000): Promise<any> {
    const { result } = await this.invokeRequestWithFallback(payload, timeoutMs);
    return result;
  }

  /**
   * 初始化执行器
   */
  async initialize(): Promise<LxInitedData> {
    if (this.initPromise) return this.initPromise;
    if (this.initialized) {
      return {
        openDevTools: false,
        sources: this.sources
      };
    }

    if (this.explicitEnableWebExecGuard !== false) {
      const residualMarker = readLxWebExecGuard(this.guardStorage);
      if (residualMarker && isResidualWebCrashGuardMarker(residualMarker, this.pageSessionId)) {
        this.abortWithCrashGuard(residualMarker);
      }
    }

    await this.ensureWorker();

    this.initPromise = new Promise<LxInitedData>((resolve, reject) => {
      this.initResolver = resolve;
      this.initRejecter = reject;
      this.initTimeoutId = setTimeout(() => {
        const timeoutErr = new Error('脚本初始化超时');
        this.rejectInitialization(timeoutErr);
        this.terminateWorker(timeoutErr);
      }, this.initTimeoutMs);
    });

    this.postToWorker({
      type: 'initialize',
      script: this.script,
      scriptInfo: this.scriptInfo
    });

    return this.initPromise;
  }

  /**
   * 处理 HTTP 请求（优先使用主进程，绕过 CORS 限制）
   */
  private handleHttpRequest(
    url: string,
    options: any,
    callback: (err: Error | null, resp: any, body: any) => void
  ): () => void {
    let safeUrl: string;
    try {
      safeUrl = assertSafeLxRequestUrl(url);
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Blocked unsafe LX HTTP request URL');
      console.warn('[LxMusicRunner] 已拦截不安全的 LX 网络请求:', url, err.message);
      queueMicrotask(() => {
        callback(err, null, null);
      });
      return () => {};
    }

    console.log(`[LxMusicRunner] HTTP 请求: ${options.method || 'GET'} ${safeUrl}`);

    const timeout = options?.timeout || 30000;
    const requestId = `lx_http_${Date.now()}_${Math.random().toString(36).substring(7)}`;

    const hasMainProcessHttp =
      typeof window !== 'undefined' && typeof window.api?.lxMusicHttpRequest === 'function';

    if (hasMainProcessHttp) {
      window.api
        .lxMusicHttpRequest({
          url: safeUrl,
          options: {
            ...options,
            timeout
          },
          requestId
        })
        .then((response: any) => {
          callback(null, response, response.body);
        })
        .catch((error: Error) => {
          callback(error, null, null);
        });

      return () => {
        void window.api?.lxMusicHttpCancel?.(requestId);
      };
    }

    const controller = new AbortController();
    const fetchOptions: RequestInit = {
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        ...options.headers
      },
      signal: controller.signal,
      mode: 'cors',
      credentials: 'omit',
      redirect: 'manual'
    };

    if (options.body) {
      if (
        typeof options.body === 'object' &&
        !(options.body instanceof FormData) &&
        !(options.body instanceof Blob) &&
        !(options.body instanceof URLSearchParams) &&
        !(options.body instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(options.body)
      ) {
        fetchOptions.body = JSON.stringify(options.body);
      } else {
        fetchOptions.body = options.body;
      }
    } else if (options.form) {
      fetchOptions.body = new URLSearchParams(options.form);
      fetchOptions.headers = {
        ...fetchOptions.headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      };
    } else if (options.formData) {
      const formData = new FormData();
      for (const [key, value] of Object.entries(options.formData)) {
        formData.append(key, value as string);
      }
      fetchOptions.body = formData;
    }

    const timeoutId = setTimeout(() => {
      controller.abort();
    }, timeout);

    fetch(safeUrl, fetchOptions)
      .then(async (response) => {
        clearTimeout(timeoutId);
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          callback(new Error('Blocked unverified HTTP redirect in LX browser fallback fetch'), null, null);
          return;
        }
        const rawBody = await response.text();

        let parsedBody: any = rawBody;
        const contentType = response.headers.get('content-type') || '';
        if (
          contentType.includes('application/json') ||
          rawBody.startsWith('{') ||
          rawBody.startsWith('[')
        ) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            // keep raw text
          }
        }

        callback(
          null,
          {
            statusCode: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: parsedBody
          },
          parsedBody
        );
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        callback(error, null, null);
      });

    return () => controller.abort();
  }

  /**
   * 获取音乐 URL
   */
  async getMusicUrl(
    source: LxSourceKey,
    musicInfo: LxMusicInfo,
    quality: LxQuality
  ): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    const sourceConfig = this.sources[source];
    if (!sourceConfig) {
      throw new Error(`脚本不支持音源: ${source}`);
    }

    if (!sourceConfig.actions.includes('musicUrl')) {
      throw new Error(`音源 ${source} 不支持获取音乐 URL`);
    }

    let targetQuality = quality;
    if (!sourceConfig.qualitys.includes(quality)) {
      const qualityPriority: LxQuality[] = ['flac24bit', 'flac', '320k', '128k'];
      for (const q of qualityPriority) {
        if (sourceConfig.qualitys.includes(q)) {
          targetQuality = q;
          break;
        }
      }
    }

    try {
      const { result, fallbackUrl } = await this.invokeRequestWithFallback({
        source,
        action: 'musicUrl',
        info: {
          type: targetQuality,
          musicInfo
        }
      });

      let url: string | undefined;
      if (typeof result === 'string') {
        url = result;
      } else if (result && typeof result === 'object') {
        url = result.url || result.data || result;
      }

      if (typeof url !== 'string' || !url) {
        if (fallbackUrl) {
          url = fallbackUrl;
        } else {
          throw new Error(result?.message || result?.msg || '获取音乐 URL 失败');
        }
      }

      return assertSafeLxRequestUrl(url);
    } catch (error) {
      console.error('[LxMusicRunner] 获取音乐 URL 失败:', error);
      throw error;
    }
  }

  /**
   * 获取歌词
   */
  async getLyric(source: LxSourceKey, musicInfo: LxMusicInfo): Promise<LxLyricResult | null> {
    if (!this.initialized) {
      await this.initialize();
    }

    const sourceConfig = this.sources[source];
    if (!sourceConfig || !sourceConfig.actions.includes('lyric')) {
      return null;
    }

    try {
      const result = await this.invokeRequest({
        source,
        action: 'lyric',
        info: {
          type: null,
          musicInfo
        }
      });

      return result as LxLyricResult;
    } catch (error) {
      console.error('[LxMusicRunner] 获取歌词失败:', error);
      return null;
    }
  }

  /**
   * 获取封面图
   */
  async getPic(source: LxSourceKey, musicInfo: LxMusicInfo): Promise<string | null> {
    if (!this.initialized) {
      await this.initialize();
    }

    const sourceConfig = this.sources[source];
    if (!sourceConfig || !sourceConfig.actions.includes('pic')) {
      return null;
    }

    try {
      const result = await this.invokeRequest({
        source,
        action: 'pic',
        info: {
          type: null,
          musicInfo
        }
      });
      if (typeof result !== 'string') return null;
      const trimmed = result.trim();
      if (!trimmed) return null;
      try {
        assertSafeLxRequestUrl(trimmed);
        return trimmed;
      } catch {
        console.warn('[LxMusicRunner] 拦截非法或受限封面地址');
        return null;
      }
    } catch (error) {
      console.error('[LxMusicRunner] 获取封面失败:', error);
      return null;
    }
  }

  /**
   * 检查是否已初始化
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * 销毁执行器
   */
  dispose() {
    this.pendingHttpCancels.forEach((cancel) => {
      try {
        cancel();
      } catch {
        // ignore
      }
    });
    this.pendingHttpCancels.clear();

    this.rejectAllInvocations(new Error('执行器已销毁'));
    this.clearInitState();
    this.pendingWebExecKeys.clear();
    // 能够正常执行 dispose() 说明页面未卡死，仅清理属于本实例的在途标记
    this.clearOwnWebExecGuard();

    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }

    this.initialized = false;
    this.initPromise = null;
    this.sources = {};
    this.invocationFallbackUrls.clear();
  }
}

// 全局单例
let runnerInstance: LxMusicSourceRunner | null = null;

/**
 * 获取落雪音源执行器实例
 */
export const getLxMusicRunner = (): LxMusicSourceRunner | null => {
  return runnerInstance;
};

/**
 * 设置落雪音源执行器实例
 */
export const setLxMusicRunner = (runner: LxMusicSourceRunner | null): void => {
  if (runnerInstance && runnerInstance !== runner) {
    runnerInstance.dispose();
  }
  runnerInstance = runner;
};

/**
 * 初始化落雪音源执行器（从脚本内容）
 */
export const initLxMusicRunner = async (
  script: string,
  options?: LxRunnerOptions
): Promise<LxMusicSourceRunner> => {
  if (runnerInstance) {
    runnerInstance.dispose();
  }

  const runner = new LxMusicSourceRunner(script, undefined, options);
  await runner.initialize();

  runnerInstance = runner;
  return runner;
};
