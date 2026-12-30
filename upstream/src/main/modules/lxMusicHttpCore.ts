/**
 * 落雪音乐主进程出站 HTTP 安全执行器（零 Electron 依赖，可直接单测）(E4)
 * - 逐跳 SSRF 校验（协议/凭据/私网/回环/元数据 IP/内置同步域名拦截）+ DNS IP 固定（防 DNS Rebinding）
 * - 手动重定向（redirect: 'manual'，最多 5 跳），跨源重定向剥离 Authorization/Cookie/Proxy-Authorization
 * - 强制超时上限（1s–30s）、请求体上限（1 MiB）与流式响应体上限（2 MiB，防 OOM）
 */

import dns from 'node:dns/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { LookupFunction } from 'node:net';
import fetch, { type RequestInit } from 'node-fetch';

import { validateOutboundUrl } from '../../../../netlify/functions/music-api.mts';

export const MIN_LX_HTTP_TIMEOUT_MS = 1000;
export const MAX_LX_HTTP_TIMEOUT_MS = 30000;
export const DEFAULT_LX_HTTP_TIMEOUT_MS = 15000;
export const MAX_LX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_LX_HTTP_REQUEST_BYTES = 1 * 1024 * 1024;
export const MAX_LX_HTTP_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'HEAD', 'OPTIONS', 'DELETE', 'PATCH']);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'apikey',
  'x-alger-token',
  'x-netease-cookie'
]);

const LX_BLOCKED_DOMAINS = [
  'supabase.co',
  'github.com',
  'api.github.com',
  'gist.githubusercontent.com',
  'jianguoyun.com',
  'netlify.app',
  'appassets.androidplatform.net'
];

export interface LxHttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  form?: Record<string, string>;
  formData?: Record<string, string>;
  timeout?: number;
}

export interface LxHttpResponse {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: any;
}

export interface LxHttpRuntimeDeps {
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  allowPrivateForTest?: boolean;
  maxResponseBytes?: number;
}

export function isBlockedLxDomain(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!bare) return true;
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) {
    return true;
  }
  return LX_BLOCKED_DOMAINS.some((suffix) => bare === suffix || bare.endsWith(`.${suffix}`));
}

export function clampLxHttpTimeout(rawTimeout: unknown): number {
  const parsed = Number(rawTimeout);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LX_HTTP_TIMEOUT_MS;
  return Math.max(MIN_LX_HTTP_TIMEOUT_MS, Math.min(MAX_LX_HTTP_TIMEOUT_MS, Math.round(parsed)));
}

async function resolveCheckedHop(rawUrl: string, deps?: LxHttpRuntimeDeps) {
  let addresses: Array<{ address: string; family: number }> = [];
  const parsedPre = new URL(rawUrl);
  if (!deps?.allowPrivateForTest && isBlockedLxDomain(parsedPre.hostname)) {
    throw new Error(`Blocked restricted LX host: ${parsedPre.hostname}`);
  }

  let url: URL;
  if (deps?.allowPrivateForTest) {
    if (parsedPre.protocol !== 'http:' && parsedPre.protocol !== 'https:') {
      throw new Error(`Blocked disallowed protocol: ${parsedPre.protocol}`);
    }
    if (parsedPre.username || parsedPre.password) {
      throw new Error('Blocked URL credentials');
    }
    url = parsedPre;
    addresses = deps.dnsLookup
      ? await deps.dnsLookup(parsedPre.hostname)
      : await dns.lookup(parsedPre.hostname, { all: true, verbatim: true });
  } else {
    url = await validateOutboundUrl(rawUrl, {
      allowAnyPublicHost: true,
      rejectCredentials: true,
      dnsLookup: async (host) => {
        addresses = deps?.dnsLookup
          ? await deps.dnsLookup(host)
          : await dns.lookup(host, { all: true, verbatim: true });
        return addresses;
      }
    });
  }

  if (!addresses.length) {
    throw new Error('DNS resolution returned no addresses');
  }

  const lookup: LookupFunction = (host, options, callback) => {
    if (host !== url.hostname || !addresses.length) {
      return callback(new Error('Request target does not match verified DNS host'), '');
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  };

  return {
    url,
    agent: url.protocol === 'https:' ? new HttpsAgent({ lookup }) : new HttpAgent({ lookup })
  };
}

function sanitizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  };
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
    if (k.toLowerCase() === 'host') continue;
    out[k] = v;
  }
  return out;
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) continue;
    next[k] = v;
  }
  return next;
}

async function readResponseWithLimit(
  response: Awaited<ReturnType<typeof fetch>>,
  maxBytes: number
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const cl = Number(contentLengthHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      (response.body as any)?.destroy?.();
      throw new Error(`LX HTTP response exceeded size limit (${maxBytes} bytes)`);
    }
  }

  const stream = response.body;
  if (!stream) return '';

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      (stream as any)?.destroy?.();
      throw new Error(`LX HTTP response exceeded size limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function executeSafeLxHttpRequest(
  rawUrl: string,
  options: LxHttpRequestOptions = {},
  signal?: AbortSignal,
  deps?: LxHttpRuntimeDeps
): Promise<LxHttpResponse> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('LX HTTP URL is empty');
  }

  const initialMethod = String(options.method || 'GET').trim().toUpperCase();
  if (!ALLOWED_METHODS.has(initialMethod)) {
    throw new Error(`Blocked disallowed HTTP method: ${initialMethod}`);
  }

  let currentHeaders = sanitizeHeaders(options.headers);
  let requestBody: any;
  if (options.body !== undefined) {
    const bodyStr = typeof options.body === 'string' ? options.body : String(options.body);
    if (Buffer.byteLength(bodyStr, 'utf8') > MAX_LX_HTTP_REQUEST_BYTES) {
      throw new Error('LX HTTP request body exceeded size limit');
    }
    requestBody = bodyStr;
  } else if (options.form && typeof options.form === 'object') {
    const encoded = new URLSearchParams(options.form).toString();
    if (Buffer.byteLength(encoded, 'utf8') > MAX_LX_HTTP_REQUEST_BYTES) {
      throw new Error('LX HTTP form body exceeded size limit');
    }
    requestBody = encoded;
    currentHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
  } else if (options.formData && typeof options.formData === 'object') {
    const FormData = (await import('form-data')).default;
    const formData = new FormData();
    let totalLen = 0;
    for (const [key, value] of Object.entries(options.formData)) {
      const strVal = String(value ?? '');
      totalLen += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(strVal, 'utf8');
      if (totalLen > MAX_LX_HTTP_REQUEST_BYTES) {
        throw new Error('LX HTTP formData body exceeded size limit');
      }
      formData.append(key, strVal);
    }
    requestBody = formData;
  }

  const timeoutMs = clampLxHttpTimeout(options.timeout);
  const maxResponseBytes = deps?.maxResponseBytes ?? MAX_LX_HTTP_RESPONSE_BYTES;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  (timeoutId as any).unref?.();

  let currentUrl = rawUrl.trim();
  let currentMethod = initialMethod;

  try {
    for (let hop = 0; hop <= MAX_LX_HTTP_REDIRECTS; hop++) {
      const { url, agent } = await resolveCheckedHop(currentUrl, deps);
      const fetchOptions: RequestInit = {
        method: currentMethod,
        headers: currentHeaders,
        redirect: 'manual',
        agent,
        signal: controller.signal
      };
      if (requestBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        fetchOptions.body = requestBody;
      }

      const response = await fetch(url.href, fetchOptions);

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        (response.body as any)?.destroy?.();
        if (!location) {
          throw new Error(`Redirect response (${response.status}) missing Location header`);
        }
        if (hop === MAX_LX_HTTP_REDIRECTS) {
          throw new Error('LX HTTP exceeded maximum redirects');
        }
        const nextUrl = new URL(location, url);
        if (nextUrl.origin !== url.origin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders);
        }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          requestBody = undefined;
        }
        currentUrl = nextUrl.href;
        continue;
      }

      const rawBody = await readResponseWithLimit(response, maxResponseBytes);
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
          // 保留原始字符串
        }
      }

      const headers: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });

      return {
        statusCode: response.status,
        headers,
        body: parsedBody
      };
    }

    throw new Error('LX HTTP exceeded maximum redirects');
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
