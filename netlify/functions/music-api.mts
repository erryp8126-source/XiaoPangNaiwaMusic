import { foldTraditionalChinese } from "../../upstream/src/renderer/utils/catalogSearchState.ts";
import { createCatalogSearch, jooxCover, parseCatalogPages, type CatalogPage, type CatalogSong as ExternalCatalogSongDto } from '../lib/external-catalog.mts';
import {
  buildMiguGuestPlaybackPlan,
  extractMiguCandidateArtists,
  precheckMiguSearchCandidate,
  resolveMeasuredMiguBitrateBps,
} from "../lib/migu-guest.mts";
import type { Config, Context } from "@netlify/functions";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { probeTransport } from "../lib/pinned-probe.mts";

// netease-cloud-music-api-alger 在模块加载时会同步读取 tmpdir/anonymous_token
const anonTokenPath = path.resolve(os.tmpdir(), "anonymous_token");
if (!fs.existsSync(anonTokenPath)) {
  try {
    fs.writeFileSync(anonTokenPath, "", "utf-8");
  } catch {
    // ignore
  }
}

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ncmApi: Record<string, any> = require("netease-cloud-music-api-alger");

export const FALLBACK_SERVICE_VERSION = "1.1.5";
export const FALLBACK_BUILD_COMMIT = "local";

function resolveServiceVersion(): string {
  try {
    const pkg = require("../../package.json") as { version?: string };
    const ver = typeof pkg?.version === "string" ? pkg.version.trim() : "";
    if (ver) return ver;
  } catch {
    // Bundled Lambda runtime without relative package.json falls back to synced version constant
  }
  return FALLBACK_SERVICE_VERSION;
}

export const SERVICE_VERSION = resolveServiceVersion();

const DEFAULT_CN_IP = "116.25.146.177";
const MAX_BODY_BYTES = 64 * 1024; // 限制单次请求体最大 64 KB，防资源滥用
const MAX_OUTBOUND_REDIRECTS = 3;
const MAX_MEMORY_RATE_LIMIT_ENTRIES = 2000;
const MAX_BIND_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BIND_QR_IMAGE_BYTES = 1 * 1024 * 1024;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** 服务端外发音频解灰请求域名后缀白名单 */
export const OUTBOUND_AUDIO_ALLOWED_DOMAINS = new Set([
  "gdstudio.xyz",
  "163.com",
  "126.net",
  "kuwo.cn",
  "kugou.com",
  "migu.cn",
  "qq.com",
  "gtimg.cn",
  "joox.com",
]);

export const BILIBILI_AUTH_ALLOWED_DOMAINS = new Set([
  "passport.bilibili.com",
  "api.bilibili.com",
]);

export const QQ_AUTH_ALLOWED_DOMAINS = new Set([
  "ssl.ptlogin2.qq.com",
  "ptlogin2.qq.com",
  "u.y.qq.com",
  "c.y.qq.com",
  "y.qq.com",
  "graph.qq.com",
]);

export const PLATFORM_AUTH_ALLOWED_DOMAINS = new Set([
  ...BILIBILI_AUTH_ALLOWED_DOMAINS,
  ...QQ_AUTH_ALLOWED_DOMAINS,
]);

export const EXTERNAL_PLAYLIST_ALLOWED_DOMAINS = new Set([
  "qishui.douyin.com",
  "music.douyin.com",
  "y.qq.com",
  "c.y.qq.com",
  "i.y.qq.com",
  "kugou.com",
  "kuwo.cn",
  "music.163.com",
  "163cn.tv",
]);

function isAllowedOutboundDomain(host: string, allowedSuffixes: Set<string>): boolean {
  const clean = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!clean) return false;
  for (const suffix of allowedSuffixes) {
    if (clean === suffix || clean.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

export function isPublicIPv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [b0, b1, b2] = nums;
  if (b0 === 0 || b0 === 10 || b0 === 127) return false;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return false;
  if (b0 === 169 && b1 === 254) return false;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return false;
  if (b0 === 192 && b1 === 0 && b2 === 0) return false;
  if (b0 === 192 && b1 === 168) return false;
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return false;
  if (b0 >= 224) return false;
  return true;
}

function parseIPv6Hextets(rawIp: string): number[] | null {
  const addr = rawIp.split("%")[0]?.trim().toLowerCase() || "";
  if (!addr) return null;
  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segStr: string, allowEmbeddedIpv4: boolean): number[] | null => {
    if (!segStr) return [];
    const parts = segStr.split(":");
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) return null;
      if (part.includes(".")) {
        if (!allowEmbeddedIpv4 || i !== parts.length - 1) return null;
        const octets = part.split(".");
        if (octets.length !== 4) return null;
        const nums = octets.map((o) => (/^\d{1,3}$/.test(o) ? Number(o) : NaN));
        if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]);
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
}

export function isPublicIPv6(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!normalized || net.isIPv6(normalized) === false) return false;
  const h = parseIPv6Hextets(normalized);
  if (!h) return false;

  // ::/128 (unspecified) & ::1/128 (loopback)
  if (h.every((v) => v === 0)) return false;
  if (h.slice(0, 7).every((v) => v === 0) && h[7] === 1) return false;

  // ::ffff:0:0/96 (IPv4-mapped IPv6, including WHATWG hex form ::ffff:7f00:1)
  if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
    const ipv4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isPublicIPv4(ipv4);
  }

  // ::/96 (IPv4-compatible IPv6, e.g. ::127.0.0.1 / ::7f00:1)
  if (h.slice(0, 6).every((v) => v === 0)) return false;
  // ::ffff:0:0:0/96 (SIIT IPv4-translated)
  if (h.slice(0, 4).every((v) => v === 0) && h[4] === 0xffff && h[5] === 0) return false;
  // 100::/64 (Discard-Only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return false;
  // 64:ff9b::/96 (NAT64 well-known) & 64:ff9b:1::/48 (NAT64 local-use)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((v) => v === 0)) return false;
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return false;
  // 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Documentation)
  if (h[0] === 0x2001 && h[1] === 0x0000) return false;
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return false;
  if (h[0] === 0x2001 && h[1] === 0x0db8) return false;
  // 2002::/16 (6to4)
  if (h[0] === 0x2002) return false;

  if ((h[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  return true;
}

function isPublicIpAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isPublicIPv4(ip);
  if (family === 6) return isPublicIPv6(ip);
  return false;
}

export const MIN_VALID_AUDIO_BYTES = 800 * 1024;
export const MIN_SHORT_TRACK_AUDIO_BYTES = 80 * 1024;
export const SHORT_TRACK_DURATION_THRESHOLD_MS = 30_000;
export const PROBE_HTTP_TIMEOUT_MS = 1800;
export const MAX_PROBE_URL_LENGTH = 2048;
export const MAX_CONCURRENT_SOURCES = 2;
export const VERIFIED_URL_CACHE_TTL_MS = 4 * 60 * 1000;
export const DEFAULT_UNBLOCK_SOURCES = ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"] as const;
const DISALLOWED_AUDIO_CONTENT_TYPES = new Set([
  "text/html",
  "application/json",
  "application/xml",
  "application/javascript",
  "text/javascript",
  "text/plain",
  "text/xml",
  "text/css",
]);
const AUDIO_URL_EXT_REGEX = /\.(?:mp3|flac|m4a|aac|ogg|oga|wav|opus)(?:$|[?#])/i;
const PUBLIC_MEDIA_BLOCKED_DOMAINS = new Set([
  "supabase.co",
  "localhost",
  "local",
  "internal",
]);

export function resolveMinValidAudioBytes(expectedDurationMs: number = 0): number {
  if (expectedDurationMs > 0 && expectedDurationMs < SHORT_TRACK_DURATION_THRESHOLD_MS) {
    return MIN_SHORT_TRACK_AUDIO_BYTES;
  }
  return MIN_VALID_AUDIO_BYTES;
}

export function isSuspiciousKuwoPlaceholderUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (!lower.includes("kuwo") && !lower.includes("kwcdn")) return false;
  let target = lower;
  try {
    const parsed = new URL(trimmed);
    target = `${parsed.pathname}${parsed.search}`.toLowerCase() || lower;
  } catch {
    // keep raw lowercased url
  }
  return /(^|[/?&_=-])(audition|shiting|tishi|viptip|vip[_-]?tip|free[_-]?tip|notice|prompt|trylisten|try[_-]?listen|preview)([/?&_=.-]|$)/i.test(
    target
  );
}

export function parseContentRangeInfo(
  statusCode: number,
  headers: Headers
): { valid: boolean; totalBytes: number | null } {
  if (statusCode === 206) {
    const range = (headers.get("content-range") || "").trim();
    if (!range) return { valid: true, totalBytes: null };
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(range);
    if (!match) return { valid: false, totalBytes: null };
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
      return { valid: false, totalBytes: null };
    }
    if (match[3] === "*") return { valid: true, totalBytes: null };
    const total = Number(match[3]);
    if (!Number.isFinite(total) || total <= 0) return { valid: false, totalBytes: null };
    return { valid: true, totalBytes: total };
  }
  const cl = (headers.get("content-length") || "").trim();
  if (!cl) return { valid: true, totalBytes: null };
  const parsed = Number(cl);
  if (!Number.isFinite(parsed) || parsed <= 0) return { valid: false, totalBytes: null };
  return { valid: true, totalBytes: parsed };
}

export function parseTotalBytesFromHeaders(
  statusCode: number,
  headers: Headers
): number | null {
  const info = parseContentRangeInfo(statusCode, headers);
  return info.valid ? info.totalBytes : null;
}

export function isValidAudioContentType(contentType: string | null, rawUrl: string = ""): boolean {
  const normalized = (contentType || "").split(";")[0]?.trim().toLowerCase() || "";
  if (!normalized) {
    return AUDIO_URL_EXT_REGEX.test(rawUrl);
  }
  if (DISALLOWED_AUDIO_CONTENT_TYPES.has(normalized)) return false;
  if (
    normalized.startsWith("text/") ||
    normalized.startsWith("image/") ||
    normalized.startsWith("multipart/") ||
    normalized.startsWith("font/")
  ) {
    return false;
  }
  if (normalized.startsWith("audio/")) return true;
  if (
    normalized === "application/ogg" ||
    normalized === "application/octet-stream" ||
    normalized === "binary/octet-stream" ||
    normalized === "video/mp4"
  ) {
    return true;
  }
  return false;
}

export function isReasonableAudioByteSize(
  totalBytes: number | null,
  expectedDurationMs: number = 0,
  bitrateBps: number = 0
): boolean {
  if (totalBytes === null) return true;
  const minValidBytes = resolveMinValidAudioBytes(expectedDurationMs);
  if (totalBytes < minValidBytes) return false;
  if (expectedDurationMs >= 90_000) {
    const normalizedBps =
      bitrateBps > 0 ? (bitrateBps < 2000 ? bitrateBps * 1000 : bitrateBps) : 0;
    if (normalizedBps > 0) {
      const estimatedDurationMs = (totalBytes * 8 * 1000) / normalizedBps;
      if (estimatedDurationMs * 100 < expectedDurationMs * 38) {
        return false;
      }
    } else {
      const minDurationBytes = Math.floor((expectedDurationMs / 1000) * 4400);
      if (totalBytes < minDurationBytes) {
        return false;
      }
    }
  }
  return true;
}

export interface SafeFetchOptions {
  allowedSuffixes?: Set<string>;
  allowAnyPublicHost?: boolean;
  requireHttps?: boolean;
  allowedPorts?: Set<number>;
  rejectCredentials?: boolean;
  maxUrlLength?: number;
  maxRedirects?: number;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  fetchImpl?: typeof fetch;
  onResponse?: (resp: Response, url: URL) => void;
}

const AUTHORITY_USERINFO_REGEX = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

export function validateStrictProbeUrlSyntax(rawUrl: string): URL | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || trimmed.length > MAX_PROBE_URL_LENGTH) return null;
  if (AUTHORITY_USERINFO_REGEX.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port !== "" && parsed.port !== "443") return null;

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return null;
  if (net.isIP(host) && !isPublicIpAddress(host)) return null;
  if (isAllowedOutboundDomain(host, PUBLIC_MEDIA_BLOCKED_DOMAINS)) return null;

  return parsed;
}

export async function validateOutboundUrl(
  rawUrl: string,
  options: Pick<
    SafeFetchOptions,
    | "allowedSuffixes"
    | "allowAnyPublicHost"
    | "requireHttps"
    | "allowedPorts"
    | "rejectCredentials"
    | "maxUrlLength"
    | "dnsLookup"
  > = {}
): Promise<URL> {
  const trimmed = String(rawUrl || "").trim();
  if (options.maxUrlLength && trimmed.length > options.maxUrlLength) {
    throw new Error(`SSRF blocked: URL exceeds max length (${options.maxUrlLength})`);
  }
  if (options.rejectCredentials === true && AUTHORITY_USERINFO_REGEX.test(trimmed)) {
    throw new Error("SSRF blocked: URL credentials are not allowed");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`SSRF blocked: invalid URL "${rawUrl}"`);
  }
  if (options.rejectCredentials === true && (parsed.username || parsed.password)) {
    throw new Error("SSRF blocked: URL credentials are not allowed");
  }
  if (options.requireHttps === true) {
    if (parsed.protocol !== "https:") {
      throw new Error(`SSRF blocked: disallowed non-HTTPS scheme "${parsed.protocol}"`);
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`SSRF blocked: disallowed scheme "${parsed.protocol}"`);
  }
  if (options.allowedPorts && options.allowedPorts.size > 0) {
    const effectivePort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    if (!Number.isInteger(effectivePort) || !options.allowedPorts.has(effectivePort)) {
      throw new Error(`SSRF blocked: disallowed port "${effectivePort}"`);
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowedSuffixes = options.allowedSuffixes ?? OUTBOUND_AUDIO_ALLOWED_DOMAINS;
  const allowAnyPublicHost = options.allowAnyPublicHost === true;

  if (net.isIP(host)) {
    if (!isPublicIpAddress(host)) {
      throw new Error(`SSRF blocked: non-public IP literal "${host}"`);
    }
    if (!allowAnyPublicHost && !isAllowedOutboundDomain(host, allowedSuffixes)) {
      throw new Error(`SSRF blocked: IP literal not in domain allowlist "${host}"`);
    }
    return parsed;
  }

  if (allowAnyPublicHost) {
    if (isAllowedOutboundDomain(host, PUBLIC_MEDIA_BLOCKED_DOMAINS)) {
      throw new Error(`SSRF blocked: restricted host "${host}"`);
    }
  } else if (!isAllowedOutboundDomain(host, allowedSuffixes)) {
    throw new Error(`SSRF blocked: host "${host}" is not in allowlist`);
  }

  const lookupFn =
    options.dnsLookup ??
    ((h: string) => dns.lookup(h, { all: true, verbatim: true }) as Promise<Array<{ address: string; family: number }>>);

  const records = await lookupFn(host);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`SSRF blocked: DNS resolution returned no addresses for "${host}"`);
  }
  for (const rec of records) {
    if (!isPublicIpAddress(rec.address)) {
      throw new Error(`SSRF blocked: host "${host}" resolved to non-public IP "${rec.address}"`);
    }
  }
  return parsed;
}

/**
 * 服务端安全外发 fetch：关闭自动跳转，逐跳校验域名白名单与全部 DNS 解析 IP（最多 3 跳），跨域名剥离敏感头并保底超时
 */
export async function safeFetchWithRedirects(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? MAX_OUTBOUND_REDIRECTS;
  const fetchFn = options.fetchImpl ?? fetch;

  let currentUrl = (await validateOutboundUrl(rawUrl, options)).toString();
  let currentHeaders = new Headers(init.headers);
  let currentMethod = (init.method || "GET").toUpperCase();
  let currentBody = init.body;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const hopSignal = init.signal ?? AbortSignal.timeout(15_000);
    const resp = await fetchFn(currentUrl, {
      ...init,
      method: currentMethod,
      body: currentBody,
      headers: currentHeaders,
      signal: hopSignal,
      redirect: "manual",
    });
    const currentParsed = new URL(currentUrl);
    options.onResponse?.(resp, currentParsed);

    if (!REDIRECT_STATUS_CODES.has(resp.status)) {
      return resp;
    }

    if (hop >= maxRedirects) {
      throw new Error(`SSRF blocked: exceeded maximum redirect hops (${maxRedirects})`);
    }

    const location = resp.headers.get("location")?.trim();
    if (!location) {
      return resp;
    }

    const resolvedNext = new URL(location, currentUrl).toString();
    const validatedNext = await validateOutboundUrl(resolvedNext, options);

    const sameOrigin =
      validatedNext.hostname.toLowerCase() === currentParsed.hostname.toLowerCase() &&
      validatedNext.protocol === currentParsed.protocol &&
      validatedNext.port === currentParsed.port;
    if (!sameOrigin) {
      currentHeaders = new Headers(currentHeaders);
      currentHeaders.delete("authorization");
      currentHeaders.delete("cookie");
      currentHeaders.delete("apikey");
      currentHeaders.delete("x-alger-token");
      currentHeaders.delete("x-netease-cookie");
      currentHeaders.delete("proxy-authorization");
    }
    if (
      (resp.status === 301 || resp.status === 302 || resp.status === 303) &&
      currentMethod !== "GET" &&
      currentMethod !== "HEAD"
    ) {
      currentMethod = "GET";
      currentBody = undefined;
      currentHeaders = new Headers(currentHeaders);
      currentHeaders.delete("content-length");
      currentHeaders.delete("content-type");
    }
    currentUrl = validatedNext.toString();
  }

  throw new Error(`SSRF blocked: exceeded maximum redirect hops (${maxRedirects})`);
}

/** 严格 CORS 来源白名单：生产环境仅允许自有部署域名；仅 NETLIFY_DEV=true 时放行本地调试 */
const EXACT_ALLOWED_ORIGINS = new Set([
  "https://xiaopang-naiwa-music.netlify.app",
  "https://erryp8126-source.github.io",
]);

function isTrustedOrigin(origin: string): boolean {
  const normalized = origin.trim().replace(/\/+$/, "").toLowerCase();
  if (EXACT_ALLOWED_ORIGINS.has(normalized)) return true;
  if (/^https:\/\/[a-z0-9-]+--xiaopang-naiwa-music\.netlify\.app$/.test(normalized)) return true;
  if (process.env.NETLIFY_DEV === "true" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized)) {
    return true;
  }
  return false;
}

/** 优先提取 Origin，缺失时回退提取 Referer 的 origin */
function extractRequestOrigin(req: Request): string | null {
  const originHeader = req.headers.get("origin")?.trim();
  if (originHeader) return originHeader;

  const refererHeader = req.headers.get("referer")?.trim();
  if (refererHeader) {
    try {
      const parsed = new URL(refererHeader);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      return null;
    }
  }
  return null;
}

let warnedNoApiSecret = false;

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 服务端鉴权：
 * - 若配置了环境变量 APP_API_SECRET，强制校验 X-App-Api-Key 或 HMAC-SHA256 签名（X-App-Timestamp + X-App-Signature）
 * - 未配置时仅允许已通过严格 Origin/Referer 白名单校验的可信前端来源，并记录一次告警日志
 */
function verifyApiCredential(req: Request, apiPath: string): boolean {
  const secret = (process.env.APP_API_SECRET || "").trim();
  if (!secret) {
    if (!warnedNoApiSecret) {
      warnedNoApiSecret = true;
      console.warn(
        "[music-api] APP_API_SECRET is not configured; allowing trusted Origin/Referer requests only."
      );
    }
    return true;
  }

  const providedKey = req.headers.get("x-app-api-key")?.trim();
  if (providedKey && timingSafeEqualStr(providedKey, secret)) {
    return true;
  }

  const tsRaw = req.headers.get("x-app-timestamp")?.trim();
  const sigRaw = req.headers.get("x-app-signature")?.trim()?.toLowerCase();
  if (tsRaw && sigRaw) {
    const tsNum = Number(tsRaw);
    if (Number.isFinite(tsNum)) {
      const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
      if (Math.abs(Date.now() - tsMs) <= 5 * 60 * 1000) {
        const expected = crypto
          .createHmac("sha256", secret)
          .update(`${tsRaw}:${req.method.toUpperCase()}:${apiPath}`)
          .digest("hex");
        if (timingSafeEqualStr(sigRaw, expected)) {
          return true;
        }
      }
    }
  }

  return false;
}

const memoryRateLimitMap = new Map<string, { count: number; expiresAt: number }>();

export function extractClientIp(req: Request, context?: Context): string {
  const nfIp = req.headers.get("x-nf-client-connection-ip")?.trim();
  if (nfIp) return nfIp;
  const ctxIp = typeof (context as any)?.ip === "string" ? String((context as any).ip).trim() : "";
  if (ctxIp) return ctxIp;
  const xffRaw = req.headers.get("x-forwarded-for");
  if (xffRaw) {
    const parts = xffRaw
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  return "unknown";
}

export const UNBLOCK_ROUTES = new Set(["/music", "/music/unblock"]);
export const AUDIO_PROBE_ROUTES = new Set(["/music/probe"]);

export const PLATFORM_BIND_ROUTES = new Set([
  "/bind/bilibili/qr/generate",
  "/bind/bilibili/qr/poll",
  "/bind/bilibili/nav",
  "/bind/bilibili/fav/folders",
  "/bind/bilibili/fav/resources",
  "/bind/bilibili/audio/resolve",
  "/bind/qq/qr/generate",
  "/bind/qq/qr/poll",
  "/bind/qq/profile",
  "/bind/qq/playlists",
  "/bind/qq/playlist/detail",
  "/bind/qq/unblock",
]);

export const EXTERNAL_PLAYLIST_ROUTES = new Set(["/playlist/import/external"]);

export const EXTERNAL_CATALOG_ROUTES = new Set(["/search/external", "/external/lyric"]);

export const AUTH_COOKIE_ROUTES = new Set([
  "/login/qr/check",
  "/login/cellphone",
  "/login/status",
  "/captcha/sent",
  "/logout",
  ...PLATFORM_BIND_ROUTES,
]);

export const WRITE_RATE_LIMIT_ROUTES = new Set([
  ...AUTH_COOKIE_ROUTES,
  ...EXTERNAL_PLAYLIST_ROUTES,
  "/login/qr/key",
  "/login/qr/create",
  "/like",
  "/scrobble",
  "/fm_trash",
  "/recommend/songs/dislike",
  "/playlist/create",
  "/playlist/tracks",
  "/playlist/subscribe",
  "/playlist/import/name/task/create",
  "/album/sub",
  "/dj/sub",
]);

export type RateLimitTier = "standard" | "unblock" | "write";

export interface RateLimitPolicy {
  tier: RateLimitTier;
  maxReq: number;
  windowSec: number;
}

export function resolveRateLimitPolicy(apiPath: string): RateLimitPolicy {
  const cleanPath = apiPath.replace(/\/+$/, "") || "/";
  const baseWindowSec = Math.max(1, Number(process.env.RATE_LIMIT_WINDOW_SEC || 60) || 60);
  const strictWindowSec = Math.max(
    1,
    Number(process.env.RATE_LIMIT_STRICT_WINDOW_SEC || baseWindowSec) || baseWindowSec
  );

  if (UNBLOCK_ROUTES.has(cleanPath) || AUDIO_PROBE_ROUTES.has(cleanPath)) {
    const maxReq = Math.max(
      1,
      Number(process.env.RATE_LIMIT_UNBLOCK_MAX || process.env.RATE_LIMIT_STRICT_MAX || 30) || 30
    );
    return { tier: "unblock", maxReq, windowSec: strictWindowSec };
  }

  if (AUTH_COOKIE_ROUTES.has(cleanPath) || WRITE_RATE_LIMIT_ROUTES.has(cleanPath)) {
    const maxReq = Math.max(
      1,
      Number(process.env.RATE_LIMIT_WRITE_MAX || process.env.RATE_LIMIT_STRICT_MAX || 30) || 30
    );
    return { tier: "write", maxReq, windowSec: strictWindowSec };
  }

  const maxReq = Math.max(1, Number(process.env.RATE_LIMIT_MAX || 120) || 120);
  return { tier: "standard", maxReq, windowSec: baseWindowSec };
}

interface RateLimitDecision {
  allowed: boolean;
  tier: RateLimitTier;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimitBlobsStoreLike {
  getWithMetadata(
    key: string,
    options: { type: "json" }
  ): Promise<{ data?: any; etag?: string } | null>;
  setJSON(
    key: string,
    data: unknown,
    options?: { onlyIfNew?: boolean } | { onlyIfMatch?: string }
  ): Promise<{ etag?: string; modified: boolean }>;
}

const MAX_RATE_LIMIT_CAS_RETRIES = 6;

export async function incrementBlobsRateLimitCas(
  store: RateLimitBlobsStoreLike,
  key: string,
  options: {
    maxReq: number;
    windowBucket: number;
    tier: RateLimitTier;
    retryAfterSec: number;
  }
): Promise<RateLimitDecision> {
  const { maxReq, windowBucket, tier, retryAfterSec } = options;
  for (let attempt = 0; attempt < MAX_RATE_LIMIT_CAS_RETRIES; attempt++) {
    const existing = await store.getWithMetadata(key, { type: "json" });
    if (!existing) {
      const writeRes = await store.setJSON(
        key,
        { count: 1, windowBucket, updatedAt: Date.now() },
        { onlyIfNew: true }
      );
      if (writeRes?.modified) {
        return {
          allowed: 1 <= maxReq,
          tier,
          limit: maxReq,
          remaining: Math.max(0, maxReq - 1),
          retryAfterSec,
        };
      }
    } else {
      const currentCount = Number(existing.data?.count) || 0;
      if (currentCount >= maxReq) {
        return {
          allowed: false,
          tier,
          limit: maxReq,
          remaining: 0,
          retryAfterSec,
        };
      }
      const nextCount = currentCount + 1;
      if (!existing.etag) {
        throw new Error("Missing ETag for CAS rate-limit entry");
      }
      const writeRes = await store.setJSON(
        key,
        { count: nextCount, windowBucket, updatedAt: Date.now() },
        { onlyIfMatch: existing.etag }
      );
      if (writeRes?.modified) {
        return {
          allowed: nextCount <= maxReq,
          tier,
          limit: maxReq,
          remaining: Math.max(0, maxReq - nextCount),
          retryAfterSec,
        };
      }
    }

    if (attempt < MAX_RATE_LIMIT_CAS_RETRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 10)));
    }
  }

  return {
    allowed: false,
    tier,
    limit: maxReq,
    remaining: 0,
    retryAfterSec,
  };
}

export function recordBoundedMemoryRateLimit(
  map: Map<string, { count: number; expiresAt: number }>,
  key: string,
  nowMs: number,
  windowSec: number,
  maxEntries: number = MAX_MEMORY_RATE_LIMIT_ENTRIES
): number {
  if (map.size >= maxEntries && !map.has(key)) {
    for (const [k, entry] of map.entries()) {
      if (entry.expiresAt <= nowMs) map.delete(k);
    }
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  const current = map.get(key);
  const nextCount = current && current.expiresAt > nowMs ? current.count + 1 : 1;
  map.delete(key);
  map.set(key, { count: nextCount, expiresAt: nowMs + windowSec * 1000 });
  return nextCount;
}

/**
 * 按客户端 IP（x-nf-client-connection-ip）及路由级别（standard / unblock / write）执行分桶窗口限流：
 * 1. 优先使用可配置的外部 Redis REST 存储（RATE_LIMIT_REDIS_REST_URL + RATE_LIMIT_REDIS_REST_TOKEN）
 * 2. 其次使用 Netlify Blobs 部署隔离存储 + ETag CAS 原子更新（避免 Serverless 冷启动清零及并发竞态绕过）
 * 3. 本地测试或无 Blobs 运行时优雅回退至进程内存窗口计数
 */
async function checkIpRateLimit(clientIp: string, apiPath: string = "/"): Promise<RateLimitDecision> {
  const { tier, maxReq, windowSec } = resolveRateLimitPolicy(apiPath);
  const nowSec = Math.floor(Date.now() / 1000);
  const windowBucket = Math.floor(nowSec / windowSec);
  const retryAfterSec = Math.max(1, (windowBucket + 1) * windowSec - nowSec);
  const ipHash = crypto.createHash("sha256").update(clientIp).digest("hex").slice(0, 24);
  const key = `rl_${tier}_${windowBucket}_${ipHash}`;

  // 1. 可选外部 Redis REST 存储
  const redisUrl = (process.env.RATE_LIMIT_REDIS_REST_URL || "").trim().replace(/\/+$/, "");
  const redisToken = (process.env.RATE_LIMIT_REDIS_REST_TOKEN || "").trim();
  if (redisUrl && redisToken) {
    try {
      const resp = await fetch(`${redisUrl}/pipeline`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${redisToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          ["INCR", key],
          ["EXPIRE", key, windowSec + 5],
        ]),
        signal: AbortSignal.timeout(2500),
      });
      if (resp.ok) {
        const data: any = await resp.json();
        const count = Number(Array.isArray(data) ? data[0]?.result : 0);
        if (Number.isFinite(count) && count > 0) {
          return {
            allowed: count <= maxReq,
            tier,
            limit: maxReq,
            remaining: Math.max(0, maxReq - count),
            retryAfterSec,
          };
        }
      }
    } catch {
      // fall through to Netlify Blobs / memory
    }
  }

  // 2. Netlify Blobs 持久化窗口计数（基于 ETag CAS 并发重试，跨冷启动生效）
  try {
    const { getDeployStore } = await import("@netlify/blobs");
    const store = getDeployStore({ name: "music-api-ratelimit", consistency: "strong" });
    return await incrementBlobsRateLimitCas(store as unknown as RateLimitBlobsStoreLike, key, {
      maxReq,
      windowBucket,
      tier,
      retryAfterSec,
    });
  } catch {
    // 非 Netlify 运行时（如本地单测）自动回退进程内存窗口
  }

  const nowMs = Date.now();
  const nextCount = recordBoundedMemoryRateLimit(
    memoryRateLimitMap,
    key,
    nowMs,
    windowSec,
    MAX_MEMORY_RATE_LIMIT_ENTRIES
  );
  return {
    allowed: nextCount <= maxReq,
    tier,
    limit: maxReq,
    remaining: Math.max(0, maxReq - nextCount),
    retryAfterSec,
  };
}

/** 仅开放前端实际调用的网易云路由白名单，杜绝将 250+ 全量接口暴露为任意开放代理 */
const LATEST_RELEASE_PATH = "/app/latest-release";
const RELEASE_REPO = "erryp8126-source/XiaoPangNaiwaMusic";
const RELEASE_PAGE = `https://github.com/${RELEASE_REPO}/releases`;
const RELEASE_CACHE_MS = 600_000;

function releaseText(value: unknown, max: number): string {
  return typeof value === "string"
    ? value.slice(0, max)
      .replace(/<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/!?\[([^\]]*)\]\([^\r\n)]*\)/g, "$1")
      .trim()
    : "";
}

function releaseLink(value: unknown, segment: "tag" | "download"): string {
  if (typeof value !== "string" || !value.startsWith(`${RELEASE_PAGE}/${segment}/`)) return "";
  return value;
}

export function selectReleaseApkMirror(
  version: string,
  assets: { name?: unknown; digest?: unknown }[],
  config: string | undefined,
): string | null {
  if (!config) return null;
  try {
    const mirror = JSON.parse(config);
    if (mirror?.version !== version || typeof mirror.url !== "string" ||
        typeof mirror.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(mirror.sha256)) return null;
    const url = new URL(mirror.url);
    if (url.protocol !== "https:" || url.username || url.password || url.hash ||
        !/\.apk$/i.test(url.pathname)) return null;
    const digest = `sha256:${mirror.sha256.toLowerCase()}`;
    const matched = assets.some((asset) => asset?.name === mirror.asset &&
      typeof asset.name === "string" && /\.apk$/i.test(asset.name) &&
      typeof asset.digest === "string" && asset.digest.toLowerCase() === digest);
    return matched ? url.href : null;
  } catch {
    return null;
  }
}

export function selectReleaseApkAssetUrl(
  version: string,
  assets: { name?: unknown; browser_download_url?: unknown; digest?: unknown }[],
): string | null {
  const candidates = assets
    .filter((asset) => typeof asset?.name === "string" && /\.apk$/i.test(asset.name))
    .map((asset) => ({
      name: String(asset.name),
      url: releaseLink(asset.browser_download_url, "download"),
    }))
    .filter((candidate) => Boolean(candidate.url));
  if (!candidates.length) return null;
  const canonicalName = `xiaopangnaiwamusic-v${version.toLowerCase()}.apk`;
  return (
    candidates.find((c) => c.name.toLowerCase() === canonicalName)?.url ||
    candidates.find((c) => !/debug|-[0-9a-f]{7,}\.apk$/i.test(c.name))?.url ||
    candidates[0].url
  );
}

function extractReleaseApkSha256(
  apkUrl: string | null,
  assets: { name?: unknown; browser_download_url?: unknown; digest?: unknown }[],
): string | null {
  if (!apkUrl) return null;
  const matched = assets.find((asset) => releaseLink(asset?.browser_download_url, "download") === apkUrl);
  const rawDigest = typeof matched?.digest === "string" ? matched.digest.trim() : "";
  const m = /^sha256:([a-f0-9]{64})$/i.exec(rawDigest);
  return m ? m[1].toLowerCase() : null;
}

async function loadLatestRelease() {
  const githubToken = (process.env.GITHUB_RELEASE_TOKEN || process.env.GITHUB_TOKEN || "").trim();
  const response = await safeFetchWithRedirects(
    `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "XiaoPangNaiwaMusic",
        ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
      },
      signal: AbortSignal.timeout(6000),
    },
    { allowedSuffixes: new Set(["api.github.com"]), requireHttps: true }
  );
  if (!response.ok) throw new Error("Release unavailable");
  const data = await response.json();
  const version = releaseText(data.tag_name, 100).replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw new Error("Invalid release version");
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const apkUrl = selectReleaseApkAssetUrl(version, assets);
  const apkSha256 = extractReleaseApkSha256(apkUrl, assets);
  return {
    version,
    publishedAt: releaseText(data.published_at, 40),
    notes: releaseText(data.body, 12_000),
    apkUrl,
    apkMirrorUrl: apkSha256 ? selectReleaseApkMirror(version,
      assets.filter((asset) => asset.browser_download_url === apkUrl), process.env.APP_APK_MIRROR_JSON) : null,
    ...(apkSha256 ? { apkSha256 } : {}),
    releaseUrl: releaseLink(data.html_url, "tag") || `${RELEASE_PAGE}/latest`,
  };
}

let releaseCache: Awaited<ReturnType<typeof loadLatestRelease>> | undefined;
let releaseRetryAt = 0;
let releaseRequest: Promise<void> | undefined;

export function resetLatestReleaseCacheForTests(): void {
  releaseCache = undefined;
  releaseRetryAt = 0;
  releaseRequest = undefined;
}

async function latestReleaseResponse(headers: Record<string, string>): Promise<Response> {
  if (Date.now() >= releaseRetryAt) {
    releaseRequest ??= loadLatestRelease()
      .then((release) => {
        releaseCache = release;
        releaseRetryAt = Date.now() + RELEASE_CACHE_MS;
      })
      .catch(() => { releaseRetryAt = Date.now() + 60_000; })
      .finally(() => { releaseRequest = undefined; });
    await releaseRequest;
  }
  let notice: { id: string; title: string; content: string } | undefined;
  try {
    const raw = JSON.parse(process.env.APP_REMOTE_NOTICE_JSON || "null");
    if (raw) {
      const id = releaseText(raw.id, 100);
      const title = releaseText(raw.title, 160);
      const content = releaseText(raw.content, 6000);
      if (id && title && content) notice = { id, title, content };
    }
  } catch {
    // An invalid optional notice must not affect release checks.
  }
  if (!releaseCache && !notice) {
    return Response.json({ code: 503 }, { status: 503, headers: { ...headers, "Cache-Control": "no-store" } });
  }
  const release = releaseCache ?? {
    version: "", publishedAt: "", notes: "", apkUrl: null, releaseUrl: `${RELEASE_PAGE}/latest`,
  };
  return Response.json({ ...release, notice }, {
    headers: {
      ...headers,
      "Cache-Control": releaseCache ? "public, max-age=600, s-maxage=600" : "no-store",
    },
  });
}

const ALLOWED_ROUTES = new Set([
  LATEST_RELEASE_PATH,
  // 认证与账号
  "/login/qr/key",
  "/login/qr/create",
  "/login/qr/check",
  "/login/status",
  "/captcha/sent",
  "/login/cellphone",
  "/logout",
  "/user/account",
  "/user/detail",
  "/user/playlist",
  "/user/record",
  "/user/follows",
  "/user/followeds",
  // 首页与推荐
  "/banner",
  "/personalized",
  "/personalized/newsong",
  "/personalized/mv",
  "/personalized/privatecontent",
  "/personalized/djprogram",
  "/recommend/songs",
  "/recommend/songs/dislike",
  "/history/recommend/songs",
  "/history/recommend/songs/detail",
  "/personal_fm",
  "/fm_trash",
  // 搜索
  "/cloudsearch",
  "/search/default",
  "/search/hot/detail",
  "/search/suggest",
  // 歌曲、歌词与互动
  "/song/detail",
  "/song/url/v1",
  "/song/download/url/v1",
  "/song/music/detail",
  "/lyric/new",
  "/like",
  "/likelist",
  "/scrobble",
  "/playmode/intelligence/list",
  // 歌单、榜单与专辑
  "/playlist/catlist",
  "/playlist/detail",
  "/playlist/create",
  "/playlist/tracks",
  "/playlist/subscribe",
  "/playlist/import/name/task/create",
  "/playlist/import/task/status",
  "/top/playlist",
  "/top/playlist/highquality",
  "/toplist",
  "/album",
  "/album/new",
  "/album/newest",
  "/album/sub",
  "/album/sublist",
  "/top/album",
  // 歌手与 MV
  "/artist/detail",
  "/artist/songs",
  "/artist/album",
  "/artist/new/song",
  "/top/artists",
  "/mv/all",
  "/mv/detail",
  "/mv/url",
  // 播客 / 电台
  "/dj/banner",
  "/dj/catelist",
  "/dj/category/recommend",
  "/dj/detail",
  "/dj/personalize/recommend",
  "/dj/program",
  "/dj/program/detail",
  "/dj/radio/hot",
  "/dj/recommend",
  "/dj/recommend/type",
  "/dj/sub",
  "/dj/sublist",
  "/dj/today/perfered",
  "/dj/toplist",
  "/comment/dj",
  // 最近播放
  "/record/recent/song",
  "/record/recent/playlist",
  "/record/recent/album",
  "/record/recent/dj",
]);

// AUTH_COOKIE_ROUTES defined & exported above near resolveRateLimitPolicy

let cachedAnonCookie = "";
let anonInitPromise: Promise<string> | null = null;

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Requested-With, X-Netease-Cookie, X-App-Api-Key, X-App-Timestamp, X-App-Signature",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin, Referer",
  };
  if (origin && isTrustedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return headers;
}

function parseCookieHeader(raw: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[decodeURIComponent(k)] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function mergeCookieString(base: Record<string, string>, extra?: string | Record<string, string>): string {
  const merged: Record<string, string> = { ...base };
  if (typeof extra === "string" && extra.trim()) {
    Object.assign(merged, parseCookieHeader(extra));
  } else if (extra && typeof extra === "object") {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== null) merged[k] = String(v);
    }
  }
  return Object.entries(merged)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function ensureAnonymousCookie(): Promise<string> {
  if (cachedAnonCookie) return cachedAnonCookie;
  if (anonInitPromise) return anonInitPromise;
  anonInitPromise = (async () => {
    try {
      const res = await ncmApi.register_anonimous({ realIP: DEFAULT_CN_IP });
      const cookies: string[] = Array.isArray(res?.cookie) ? res.cookie : [];
      const joined = cookies.map((c) => c.split(";")[0]).join("; ");
      const parsed = parseCookieHeader(joined);
      if (parsed.MUSIC_A) {
        cachedAnonCookie = `MUSIC_A=${parsed.MUSIC_A}`;
        try {
          fs.writeFileSync(anonTokenPath, parsed.MUSIC_A, "utf-8");
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore anonymous init failure
    } finally {
      anonInitPromise = null;
    }
    return cachedAnonCookie;
  })();
  return anonInitPromise;
}

function upgradeNeteaseUrlsToHttps(body: any): any {
  if (!body || typeof body !== "object") return body;
  if (Array.isArray(body.data)) {
    for (const item of body.data) {
      if (item && typeof item.url === "string" && item.url.startsWith("http://")) {
        if (item.url.includes(".music.126.net/") || item.url.includes(".126.net/")) {
          item.url = item.url.replace(/^http:\/\//i, "https://");
        }
      }
    }
  } else if (body.data && typeof body.data.url === "string" && body.data.url.startsWith("http://")) {
    if (body.data.url.includes(".music.126.net/") || body.data.url.includes(".126.net/")) {
      body.data.url = body.data.url.replace(/^http:\/\//i, "https://");
    }
  }
  return body;
}

function isMiguAudioHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.replace(/\.+$/, "").toLowerCase();
    return host === "migu.cn" || host.endsWith(".migu.cn");
  } catch {
    return false;
  }
}

function isDiscernibleAudioMime(contentType: string | null): boolean {
  const normalized = (contentType || "").split(";")[0]?.trim().toLowerCase() || "";
  return (
    normalized.startsWith("audio/") ||
    normalized === "application/ogg" ||
    normalized === "video/mp4"
  );
}

export function hasRecognizableAudioMagicBytes(prefix: Uint8Array): boolean {
  if (prefix.length < 4) return false;
  const b0 = prefix[0];
  const b1 = prefix[1];
  const b2 = prefix[2];
  const b3 = prefix[3];
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33 && b3 >= 2 && b3 <= 4) return true;
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0 && b1 !== 0xff) return true;
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return true;
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
  if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) {
    return (
      prefix.length < 12 ||
      (prefix[8] === 0x57 && prefix[9] === 0x41 && prefix[10] === 0x56 && prefix[11] === 0x45)
    );
  }
  if (b0 === 0x41 && b1 === 0x44 && b2 === 0x49 && b3 === 0x46) return true;
  if (
    prefix.length >= 8 &&
    prefix[4] === 0x66 &&
    prefix[5] === 0x74 &&
    prefix[6] === 0x79 &&
    prefix[7] === 0x70
  ) {
    return true;
  }
  return false;
}

async function readBoundedResponsePrefix(resp: Response, minBytes: number): Promise<Uint8Array | null> {
  const reader = resp.body?.getReader?.();
  if (!reader) return null;
  const prefix = new Uint8Array(minBytes);
  let total = 0;
  try {
    while (total < minBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const slice = value.subarray(0, minBytes - total);
        prefix.set(slice, total);
        total += slice.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return prefix.subarray(0, total);
}

export async function checkAudioUrlReachable(
  rawUrl: string,
  options: {
    expectedDurationMs?: number;
    bitrateBps?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    strictProbeEndpoint?: boolean;
    desktopProbe?: boolean;
    requireTrusted200?: boolean;
    onProbeTimeout?: () => void;
    onProbeResult?: (info: {
      totalBytes: number | null;
      statusCode: number;
      contentType: string | null;
    }) => void;
    fetchImpl?: typeof fetch;
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {}
): Promise<boolean> {
  if (options.strictProbeEndpoint === true && !validateStrictProbeUrlSyntax(rawUrl)) {
    return false;
  }
  if (isSuspiciousKuwoPlaceholderUrl(rawUrl)) return false;
  if (options.signal?.aborted) return false;
  const requireTrusted200 = options.requireTrusted200 ?? isMiguAudioHost(rawUrl);
  const timeoutMs = options.desktopProbe
    ? 4000
    : Math.max(500, Math.min(2000, Number(options.timeoutMs) || PROBE_HTTP_TIMEOUT_MS));
  const fetchOptions: SafeFetchOptions =
    options.strictProbeEndpoint === true
      ? {
          allowAnyPublicHost: true,
          requireHttps: true,
          allowedPorts: new Set([443]),
          rejectCredentials: true,
          maxUrlLength: MAX_PROBE_URL_LENGTH,
          fetchImpl: options.fetchImpl,
          dnsLookup: options.dnsLookup,
        }
      : {
          allowAnyPublicHost: true,
          fetchImpl: options.fetchImpl,
          dnsLookup: options.dnsLookup,
        };
  if (!options.fetchImpl) {
    Object.assign(fetchOptions, probeTransport(options.dnsLookup, undefined,
      headers => requireTrusted200 && !isDiscernibleAudioMime(headers.get("content-type"))));
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  try {
    const rangeResp = await safeFetchWithRedirects(
      rawUrl,
      {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Range: "bytes=0-1",
        },
        signal: combinedSignal,
      },
      fetchOptions
    );
    try {
      if (rangeResp.status !== 200 && rangeResp.status !== 206) {
        return false;
      }
      const contentType = rangeResp.headers.get("content-type");
      if (!isValidAudioContentType(contentType, rawUrl)) {
        return false;
      }
      const rangeInfo = parseContentRangeInfo(rangeResp.status, rangeResp.headers);
      if (!rangeInfo.valid) {
        return false;
      }
      if (
        requireTrusted200 &&
        rangeResp.status === 200 &&
        !isDiscernibleAudioMime(contentType)
      ) {
        const minPrefix = rangeInfo.totalBytes === null ? 512 : 12;
        const prefix = await readBoundedResponsePrefix(rangeResp, minPrefix);
        if (!prefix || prefix.length < minPrefix || !hasRecognizableAudioMagicBytes(prefix)) {
          return false;
        }
      }
      const ok = isReasonableAudioByteSize(
        rangeInfo.totalBytes,
        options.expectedDurationMs ?? 0,
        options.bitrateBps ?? 0
      );
      if (ok) {
        options.onProbeResult?.({
          totalBytes: rangeInfo.totalBytes,
          statusCode: rangeResp.status,
          contentType,
        });
      }
      return ok;
    } finally {
      await rangeResp.body?.cancel?.().catch(() => {});
    }
  } catch {
    if (timeoutSignal.aborted && !options.signal?.aborted) options.onProbeTimeout?.();
    return false;
  }
}

export const MIN_CANDIDATE_PASS_SCORE = 35;
export const REJECT_CANDIDATE_SCORE = -1_000_000;
export const TRUSTED_DURATION_DIFF_MS = 5_000;
export const TOLERATED_DURATION_DIFF_MS = 10_000;
const MAX_SEARCH_CANDIDATES = 8;
const KUWO_EXTENDED_CATALOG_SIZE = 20;
const MAX_PROBING_CANDIDATES = 3;
const UNKNOWN_ARTIST_PLACEHOLDERS = new Set([
  "未知歌手",
  "未知",
  "unknown",
  "unknownartist",
  "variousartists",
  "群星",
  "va",
  "none",
  "null",
]);

const LIVE_VERSION_REGEX = /(?<![a-z])live(?![a-z])|现场/i;
const SEVERE_VERSION_PATTERNS = [
  /(?<![a-z])dj(?![a-z])/i,
  /(?<![a-z])remix(?![a-z])/i,
  /(?<![a-z])cover(?![a-z])/i,
  /(?<![a-z])instrumental(?![a-z])/i,
  /(?<![a-z])karaoke(?![a-z])/i,
  /(?<![a-z])ktv(?![a-z])/i,
  /(?<![a-z])slowed(?![a-z])/i,
  /(?<![a-z])sped\s+up(?![a-z])/i,
  /(?<![a-z])speed\s+up(?![a-z])/i,
  /伴奏/,
  /翻唱/,
  /片段/,
  /铃声/,
  /纯音乐/,
  /试听/,
  /串烧/,
  /高潮版/,
];

export function normalizeTrackText(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const decoded = raw
    .replace(/&amp;/gi, "&")
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&nbsp;/gi, " ");
  let mapped = "";
  for (const ch of foldTraditionalChinese(decoded)) {
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) {
      mapped += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3000 || ch === "《" || ch === "》") {
      mapped += " ";
    } else if (ch === "【" || ch === "「") {
      mapped += "[";
    } else if (ch === "】" || ch === "」") {
      mapped += "]";
    } else {
      mapped += ch;
    }
  }
  return mapped.toLowerCase().replace(/\s+/g, " ").trim();
}

function stripBracketSuffixes(normalized: string): string {
  if (!normalized) return "";
  const cleaned = normalized
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(
      /\s+-\s+(?:live|现场|dj|remix|伴奏|翻唱|cover|片段|铃声|纯音乐|instrumental|karaoke|ktv|试听|串烧|高潮版|slowed|sped\s+up|speed\s+up|ver\.?|version|edit|mix|acoustic).*$/i,
      ""
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || normalized;
}

function compactTrackText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function splitArtistTokens(artists: string): string[] {
  const norm = normalizeTrackText(artists);
  if (!norm) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of norm.split(/[\s/,&、+·;；|]+/)) {
    const token = compactTrackText(stripBracketSuffixes(part));
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

export function parseDurationToMs(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 10_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return 0;
  const clock = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(trimmed);
  if (clock) {
    const p1 = Number(clock[1] || 0);
    const p2 = Number(clock[2] || 0);
    const p3 = clock[3] ? Number(clock[3]) : null;
    return p3 !== null ? (p1 * 3600 + p2 * 60 + p3) * 1000 : (p1 * 60 + p2) * 1000;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 10_000 ? Math.round(num * 1000) : Math.round(num);
}

export function scoreCandidateMatch(params: {
  targetTitle: string;
  targetArtists: string;
  expectedDurationMs?: number;
  candidateTitle: string;
  candidateArtists: string;
  candidateDurationMs?: number;
}): number {
  const targetRawNorm = normalizeTrackText(params.targetTitle);
  const candRawNorm = normalizeTrackText(params.candidateTitle);
  const targetCoreStr = stripBracketSuffixes(targetRawNorm);
  const candCoreStr = stripBracketSuffixes(candRawNorm);

  const targetRawCompact = compactTrackText(targetRawNorm);
  const candRawCompact = compactTrackText(candRawNorm);
  const targetCore = compactTrackText(targetCoreStr) || targetRawCompact;
  const candCore = compactTrackText(candCoreStr) || candRawCompact;

  let score = 0;

  if (targetCore) {
    if (!candCore) return REJECT_CANDIDATE_SCORE;
    if (candCore === targetCore || (candRawCompact && candRawCompact === targetRawCompact)) {
      score += 60;
      if (candRawCompact === targetRawCompact) score += 10;
    } else if (targetCore.length >= 2 && candCore.includes(targetCore)) {
      score += 42;
    } else if (
      candCore.length >= 2 &&
      targetCore.includes(candCore) &&
      candCore.length / targetCore.length >= 0.5
    ) {
      score += 32;
    } else {
      const targetTokens = (targetCoreStr.match(/[\p{L}\p{N}]{2,}/gu) || []).map((t) =>
        compactTrackText(t)
      );
      if (targetTokens.length >= 2 && targetTokens.every((t) => candCore.includes(t))) {
        score += 30;
      } else {
        return REJECT_CANDIDATE_SCORE;
      }
    }
  }

  const targetArtistTokens = splitArtistTokens(params.targetArtists);
  const candArtistTokens = splitArtistTokens(params.candidateArtists);
  if (targetArtistTokens.length > 0 && candArtistTokens.length > 0) {
    const matched = targetArtistTokens.filter((t) =>
      candArtistTokens.some(
        (c) => c === t || (Math.min(c.length, t.length) >= 2 && (c.includes(t) || t.includes(c)))
      )
    ).length;
    if (matched === targetArtistTokens.length) {
      score += 40;
    } else if (matched > 0) {
      score += 30;
    } else {
      score -= 65;
    }
  }

  if (LIVE_VERSION_REGEX.test(candRawNorm) && !LIVE_VERSION_REGEX.test(targetRawNorm)) {
    score -= 45;
  }
  const hasUndesiredVersion = SEVERE_VERSION_PATTERNS.some(
    (pat) => pat.test(candRawNorm) && !pat.test(targetRawNorm)
  );
  if (hasUndesiredVersion) {
    score -= 105;
  }

  const expectedDurationMs = params.expectedDurationMs ?? 0;
  const candidateDurationMs = params.candidateDurationMs ?? 0;
  if (expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS && candidateDurationMs > 0) {
    const diffMs = Math.abs(candidateDurationMs - expectedDurationMs);
    const ratio = diffMs / expectedDurationMs;
    if (diffMs <= 15_000) {
      score += 25;
    } else if (ratio <= 0.2) {
      score += 10;
    } else if (ratio <= 0.35) {
      score -= 15;
    } else {
      score -= 85;
    }
  }

  return score;
}

function extractArtistTokenSetsJs(artists: string): { primary: string[]; aliases: string[] } {
  const norm = normalizeTrackText(artists);
  if (!norm) return { primary: [], aliases: [] };
  const primary = splitArtistTokens(norm.replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " "));
  const fallbackPrimary = primary.length > 0 ? primary : splitArtistTokens(norm);
  const aliases: string[] = [];
  const aliasMatches = norm.match(/\(([^)]*)\)|\[([^\]]*)\]|\{([^}]*)\}/g) || [];
  for (const grp of aliasMatches) {
    const inner = grp.slice(1, -1).trim();
    if (!inner || LIVE_VERSION_REGEX.test(inner) || SEVERE_VERSION_PATTERNS.some((p) => p.test(inner))) {
      continue;
    }
    for (const tok of splitArtistTokens(inner)) {
      if (!fallbackPrimary.includes(tok) && !aliases.includes(tok)) aliases.push(tok);
    }
  }
  return { primary: fallbackPrimary, aliases };
}

function artistTokensMatchJs(t: string, c: string): boolean {
  return c === t || (Math.min(c.length, t.length) >= 2 && (c.includes(t) || t.includes(c)));
}

// Automatic playback must not turn a partial artist search hit into an exact match.
// Keep the bilingual stage names accepted by the Android player (e.g. G.E.M.邓紫棋).
function recordingArtistMatches(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length < 2) return false;
  const han = longer.replace(/[^\u3400-\u4dbf\u4e00-\u9fff]/g, "");
  const latin = longer.replace(/[^a-z0-9]/g, "");
  return Boolean(han && latin && (shorter === han || shorter === latin));
}

function normalizeAlbumForCompare(raw: string): string {
  const norm = normalizeTrackText(raw);
  if (!norm) return "";
  return compactTrackText(stripBracketSuffixes(norm)) || compactTrackText(norm);
}

function albumsMatch(targetAlbum: string, candidateAlbum: string): boolean {
  const t = normalizeAlbumForCompare(targetAlbum);
  const c = normalizeAlbumForCompare(candidateAlbum);
  if (t.length < 2 || c.length < 2) return false;
  if (t === "unknown" || t === "unknownalbum" || c === "unknown" || c === "unknownalbum") return false;
  return t === c || c.includes(t) || t.includes(c);
}

function evaluateCandidateRankingSignals(params: {
  matchRecordingArtist?: boolean;
  targetTitle: string;
  targetArtists: string;
  expectedDurationMs: number;
  targetAlbum: string;
  candidateTitle: string;
  candidateArtists: string;
  candidateDurationMs: number;
  candidateAlbum: string;
}): {
  hasVersionPenalty: boolean;
  coreAndArtistReliable: boolean;
  durationTrustTier: number;
  artistMatchTier: number;
  albumMatched: boolean;
  durationDiffMs: number;
} {
  const targetRawNorm = normalizeTrackText(params.targetTitle);
  const candRawNorm = normalizeTrackText(params.candidateTitle);
  const targetCoreStr = stripBracketSuffixes(targetRawNorm);
  const candCoreStr = stripBracketSuffixes(candRawNorm);
  const targetRawCompact = compactTrackText(targetRawNorm);
  const candRawCompact = compactTrackText(candRawNorm);
  const targetCore = compactTrackText(targetCoreStr) || targetRawCompact;
  const candCore = compactTrackText(candCoreStr) || candRawCompact;

  const titleCoreReliable =
    !targetCore || candCore === targetCore || (Boolean(candRawCompact) && candRawCompact === targetRawCompact);

  const targetSet = extractArtistTokenSetsJs(params.targetArtists);
  const candSet = extractArtistTokenSetsJs(params.candidateArtists);
  const hasTargetArtist = targetSet.primary.length > 0 || targetSet.aliases.length > 0;
  const candAll = Array.from(new Set([...candSet.primary, ...candSet.aliases]));
  const candWhole = compactTrackText(normalizeTrackText(params.candidateArtists));
  const candEffectivePool = UNKNOWN_ARTIST_PLACEHOLDERS.has(candWhole)
    ? []
    : candAll.filter((tok) => !UNKNOWN_ARTIST_PLACEHOLDERS.has(tok));
  const candEffectivePrimary =
    candEffectivePool.length === 0
      ? []
      : candSet.primary.filter((tok) => !UNKNOWN_ARTIST_PLACEHOLDERS.has(tok));
  const effectivePrimaryPool = candEffectivePrimary.length > 0 ? candEffectivePrimary : candEffectivePool;

  let artistReliable = true;
  let artistMatchTier = 0;
  if (hasTargetArtist) {
    if (candEffectivePool.length === 0) {
      artistReliable = false;
      artistMatchTier = 0;
    } else {
      const match = params.matchRecordingArtist ? recordingArtistMatches : artistTokensMatchJs;
      const pMatched = targetSet.primary.filter((t) => candEffectivePool.some((c) => match(t, c))).length;
      const aMatched = targetSet.aliases.filter((t) => candEffectivePool.some((c) => match(t, c))).length;
      const anyMatched = pMatched > 0 || aMatched > 0;
      const allTargetMatched =
        (targetSet.primary.length > 0 && pMatched === targetSet.primary.length) ||
        (targetSet.aliases.length > 0 && aMatched === targetSet.aliases.length);
      const targetAll = Array.from(new Set([...targetSet.primary, ...targetSet.aliases]));
      const hasExtra = effectivePrimaryPool.some((c) => !targetAll.some((t) => match(t, c)));
      artistReliable = anyMatched;
      artistMatchTier = allTargetMatched && !hasExtra ? 3 : allTargetMatched ? 2 : anyMatched ? 1 : 0;
    }
  }

  const candLive = LIVE_VERSION_REGEX.test(candRawNorm);
  const targetLive = LIVE_VERSION_REGEX.test(targetRawNorm);
  const hasUndesiredVersion = SEVERE_VERSION_PATTERNS.some(
    (pat) => pat.test(candRawNorm) && !pat.test(targetRawNorm)
  );
  const hasMissingRequestedVersion = SEVERE_VERSION_PATTERNS.some(
    (pat) => pat.test(targetRawNorm) && !pat.test(candRawNorm)
  );
  const hasVersionPenalty =
    (candLive && !targetLive) || (targetLive && !candLive) || hasUndesiredVersion || hasMissingRequestedVersion;

  let durationTrustTier = 0;
  let durationDiffMs = Number.MAX_SAFE_INTEGER;
  if (params.expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS && params.candidateDurationMs > 0) {
    durationDiffMs = Math.abs(params.candidateDurationMs - params.expectedDurationMs);
    const ratio = durationDiffMs / params.expectedDurationMs;
    if (durationDiffMs <= TRUSTED_DURATION_DIFF_MS && ratio <= 0.2) durationTrustTier = 3;
    else if (durationDiffMs <= TOLERATED_DURATION_DIFF_MS && ratio <= 0.2) durationTrustTier = 2;
    else if (ratio <= 0.2) durationTrustTier = 1;
    else durationTrustTier = -1;
  }

  return {
    hasVersionPenalty,
    coreAndArtistReliable: titleCoreReliable && artistReliable,
    durationTrustTier,
    artistMatchTier,
    albumMatched: albumsMatch(params.targetAlbum, params.candidateAlbum),
    durationDiffMs,
  };
}

export function rankCandidates<T>(
  items: T[],
  extractor: (item: T) => { title: string; artists: string; durationMs?: number; album?: string },
  target: { targetTitle: string; targetArtists: string; expectedDurationMs?: number; targetAlbum?: string }
): Array<{ item: T; score: number }> {
  const expectedDurationMs = target.expectedDurationMs ?? 0;
  const targetAlbum = target.targetAlbum ?? "";
  return items
    .slice(0, MAX_SEARCH_CANDIDATES)
    .map((item, idx) => {
      const info = extractor(item);
      const durationMs = info.durationMs ?? 0;
      const score = scoreCandidateMatch({
        targetTitle: target.targetTitle,
        targetArtists: target.targetArtists,
        expectedDurationMs,
        candidateTitle: info.title,
        candidateArtists: info.artists,
        candidateDurationMs: durationMs,
      });
      const sig = evaluateCandidateRankingSignals({
        targetTitle: target.targetTitle,
        targetArtists: target.targetArtists,
        expectedDurationMs,
        targetAlbum,
        candidateTitle: info.title,
        candidateArtists: info.artists,
        candidateDurationMs: durationMs,
        candidateAlbum: info.album ?? "",
      });
      return { item, score, idx, ...sig };
    })
    .filter((entry) => entry.score >= MIN_CANDIDATE_PASS_SCORE)
    .sort((a, b) => {
      if (a.hasVersionPenalty !== b.hasVersionPenalty) return a.hasVersionPenalty ? 1 : -1;
      if (a.coreAndArtistReliable !== b.coreAndArtistReliable) return a.coreAndArtistReliable ? -1 : 1;
      if (a.durationTrustTier !== b.durationTrustTier) return b.durationTrustTier - a.durationTrustTier;
      if (a.artistMatchTier !== b.artistMatchTier) return b.artistMatchTier - a.artistMatchTier;
      if (a.albumMatched !== b.albumMatched) return a.albumMatched ? -1 : 1;
      if (a.score !== b.score) return b.score - a.score;
      if (a.durationDiffMs !== b.durationDiffMs) return a.durationDiffMs - b.durationDiffMs;
      return a.idx - b.idx;
    })
    .map(({ item, score }) => ({ item, score }));
}

export const KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS = 90_000;
export const KUWO_PRIMARY_MAX_DURATION_DIFF_MS = 10_000;
const SAFE_KUWO_RID_REGEX = /^(?!0+$)(?!null$)(?!undefined$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/i;
const OST_QUALIFIER_REGEX =
  /电视剧|电影|影视|网剧|动画|动漫|主题曲|片头曲|片尾曲|插曲|推广曲|宣传曲|原声|(?<![a-z])ost(?![a-z])/i;
// Only qualifiers, never the song's main title. Keep distinct arrangements separate
// even when a catalog reports the original performer and exactly the same duration.
const ARRANGEMENT_QUALIFIER =
  /^(?:二胡|古筝|琵琶|小提琴|萨克斯)(?:独奏|演奏)?版?$|(?:弹唱|变音|变声|变调|变速|枪声|加速挑战|交谊舞|律动|教堂|氛围|电音|合唱|对唱|重生|超快)版$|^(?:\d*[男女](?:声|生)?|\d+(?:\.\d+)?[x倍])版$/;

function isRecordingDurationMismatch(
  expectedDurationMs: number,
  candidateDurationMs: number
): boolean {
  return (
    expectedDurationMs >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS &&
    candidateDurationMs > 0 &&
    Math.abs(candidateDurationMs - expectedDurationMs) > KUWO_PRIMARY_MAX_DURATION_DIFF_MS
  );
}

export const isKuwoPrimaryDurationMismatch = isRecordingDurationMismatch;

export function extractVersionQualifierTags(rawTitle: string): Set<string> {
  const norm = normalizeTrackText(rawTitle);
  const tags = new Set<string>();
  if (!norm) return tags;

  const qualifiers: string[] = [];
  let rest = norm;
  const bracketRe = /\(([^()]*)\)|\[([^\[\]]*)\]|\{([^{}]*)\}/g;
  while (bracketRe.test(rest)) {
    rest = rest.replace(bracketRe, (_, p, s, c) => {
      const seg = String(p ?? s ?? c ?? "").trim();
      if (seg) qualifiers.push(seg);
      return " ";
    });
    bracketRe.lastIndex = 0;
  }
  let core = rest.replace(/\s+/g, " ").trim();
  const dash = /\s+[-–—]\s+(.+)$/.exec(core);
  if (dash) {
    if (dash[1].trim()) qualifiers.push(dash[1].trim());
    core = core.slice(0, dash.index).trim();
  }

  for (const seg of qualifiers) {
    const isOst = OST_QUALIFIER_REGEX.test(seg);
    const hasEnLive =
      /(?<![a-z])(?:live|concert|unplugged)(?![a-z])/i.test(seg) && !/live\s+action/i.test(seg);
    const hasCnLive = isOst
      ? /现场版|演唱会|音乐汇|巡演/.test(seg)
      : /现场|演唱会|音乐会|音乐汇|巡演|巡回|音乐节|巅峰之夜|颁奖典礼|国庆特辑/.test(seg);
    if (hasEnLive || hasCnLive) tags.add("live");

    if (/伴奏|消音|纯音乐|(?<![a-z])(?:instrumental|karaoke|ktv)(?![a-z])/i.test(seg)) {
      tags.add("accompaniment");
    }
    if (/(?<![a-z])(?:dj|remix|mix|slowed|sped\s+up|speed\s+up)(?![a-z])|串烧|混音|加速版|降调版|升调版/i.test(seg)) {
      tags.add("remix_dj");
    }
    if (/(?<![a-z])cover(?![a-z])|翻唱|翻自|改编|originally performed by|tribute version/i.test(seg)) {
      tags.add("cover");
    }
    if (/片段|铃声|试听|高潮版|^mp3\.\d+$/i.test(seg)) {
      tags.add("clip");
    }
    // Only version qualifiers participate. A song titled "钢琴曲" or "Mix Tape" is not an edit.
    if (!isOst) {
      const arrangement = seg.replace(/\s+/g, "");
      if (arrangement === "popmix" || ARRANGEMENT_QUALIFIER.test(arrangement)) tags.add("arrangement:" + arrangement.replace(/版$/, ""));
      if (/清唱|(?<![a-z])a\s*cap+pella(?![a-z])/.test(seg)) tags.add("acapella");
      if (/钢琴(?:演奏)?版|钢琴曲|乐器版|吉他版|(?<![a-z])piano(?![a-z])/.test(seg)) tags.add("instrumental");
      if (/重录|重新录制|['’]s version|re[- ]?recorded/.test(seg)) tags.add("rerecording");
      if (/自白版|旁白|解说|voice memo|commentary/.test(seg)) tags.add("spoken");
      if (/不插电|(?<![a-z])(?:acoustic|stripped)(?![a-z])/.test(seg)) tags.add("acoustic");
      if (/专属$|定制版/.test(seg)) tags.add("personalized");
      if (/^(?:国语|普通话|华语)(?:版)?$/.test(seg)) tags.add("mandarin");
      if (/^粤语(?:版)?$/.test(seg)) tags.add("cantonese");
    }
    if (
      !isOst &&
      (/^(?:dj\s*)?电台(?:版|节目)?$/i.test(seg) ||
        /电台版|(?<![a-z])radio(?:\s+(?:edit|mix|ver\.?|version))?(?![a-z])/i.test(seg))
    ) {
      tags.add("radio");
    }
    if ((!isOst && /^治愈(?:系|版)?$/.test(seg)) || /(?:治愈|热血\s*epic)\s*版/i.test(seg)) {
      tags.add("healing");
    }
    if (
      (!isOst &&
        (/环绕/.test(seg) ||
          /(?<![a-z0-9])3d(?!\s*(?:动画|电影|游戏))(?![a-z0-9])/i.test(seg))) ||
      /(?:3d|环绕)\s*版/i.test(seg)
    ) {
      tags.add("spatial");
    }
  }

  if (/(?:现场|演唱会|音乐汇)版$/.test(core)) tags.add("live");
  if (/伴奏版$/.test(core)) tags.add("accompaniment");
  if (/电台版$/.test(core)) tags.add("radio");
  if (/治愈版$/.test(core)) tags.add("healing");
  if (/(?:3d)?环绕版$/i.test(core)) tags.add("spatial");

  return tags;
}

// A guest can be listed in the title, the artist field, or both. Only parse explicit
// credit markers and leave the original metadata intact for display and version checks.
function recordingCredits(title: string, artists: string) {
  const guests: string[] = [];
  const hint = /(?:f(?:eat|t)|ｆ(?:ｅａｔ|ｔ))/i;
  if (!hint.test(title) && !hint.test(artists)) return { title, artists, guests, lead: artists };
  const collect = (original: string, guest: string) => {
    if (!compactTrackText(guest)) return original;
    guests.push(guest.trim());
    return " ";
  };
  const split = (value: string) => normalizeTrackText(value)
    .replace(/[(\[{] *(?:featuring|feat|ft)(?:\. *| )([^()[\]{}]+)[)\]}]/g, collect)
    .replace(/(?: [-–—])? (?:featuring|feat|ft)(?:\. *| )([^()[\]{}]+)(?=$|[(\[{])/, collect)
    .trim();
  const song = split(title);
  const lead = split(artists);
  return { title: song, artists: [lead, ...guests].join(" / "), guests, lead };
}

// Aliases can identify the lead, but a name in parentheses is not a second performer.
function accountsForGuests(row: ReturnType<typeof recordingCredits>, required: string[]) {
  const lead = compactTrackText(normalizeTrackText(row.lead));
  if (!compactTrackText(row.title) || !lead || UNKNOWN_ARTIST_PLACEHOLDERS.has(lead)) return false;
  if (!required.length) return true;
  const primary = extractArtistTokenSetsJs(row.artists).primary;
  return required.flatMap(splitArtistTokens).every((t) => primary.some((c) => recordingArtistMatches(t, c)));
}

// Some catalogs append 乐队 to a single band name. Never infer a band from
// a substring, an artist list, or a track with no reliable time reference.
function isBandCreditVariant(
  target: ReturnType<typeof recordingCredits>, duration: number,
  candidate: ReturnType<typeof recordingCredits>, otherDuration: number
): boolean {
  if (target.artists === candidate.artists || target.guests.length || candidate.guests.length ||
      !(duration >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS &&
      Math.abs(otherDuration - duration) <= TRUSTED_DURATION_DIFF_MS)) return false;
  const a = normalizeTrackText(target.artists);
  const b = normalizeTrackText(candidate.artists);
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (long !== short + "乐队" || !/^[\u3400-\u4dbf\u4e00-\u9fff]{2,}$/.test(short) ||
      short.endsWith("乐队") || UNKNOWN_ARTIST_PLACEHOLDERS.has(short)) return false;
  const name = normalizeTrackText(target.title);
  return !!compactTrackText(name) && name === normalizeTrackText(candidate.title);
}

export function isAutoUnblockSameVersionCandidate(params: {
  targetTitle: string;
  targetArtists: string;
  expectedDurationMs?: number;
  targetAlbum?: string;
  candidateTitle: string;
  candidateArtists: string;
  candidateDurationMs?: number;
  candidateAlbum?: string;
}): boolean {
  const target = recordingCredits(params.targetTitle, params.targetArtists);
  const candidate = recordingCredits(params.candidateTitle, params.candidateArtists);
  if ((target.guests.length || candidate.guests.length) &&
      (!accountsForGuests(target, candidate.guests) || !accountsForGuests(candidate, target.guests))) return false;
  const bandVariant = isBandCreditVariant(
    target, params.expectedDurationMs ?? 0, candidate, params.candidateDurationMs ?? 0
  );
  const sig = evaluateCandidateRankingSignals({
    matchRecordingArtist: true,
    targetTitle: target.title,
    targetArtists: target.artists,
    expectedDurationMs: params.expectedDurationMs ?? 0,
    targetAlbum: params.targetAlbum ?? "",
    candidateTitle: candidate.title,
    candidateArtists: bandVariant ? target.artists : candidate.artists,
    candidateDurationMs: params.candidateDurationMs ?? 0,
    candidateAlbum: params.candidateAlbum ?? "",
  });
  const targetQuals = extractVersionQualifierTags(params.targetTitle);
  const candQuals = extractVersionQualifierTags(params.candidateTitle);
  // A fuzzy title or a different set of performers is useful in search, but cannot silently
  // replace the requested recording. Do not reject a known short original by its length alone.
  if (!sig.coreAndArtistReliable) return false;
  if (sig.artistMatchTier === 1 || sig.artistMatchTier === 2) return false;
  if (!(params.expectedDurationMs ?? 0) && (params.candidateDurationMs ?? 0) > 0 &&
      (params.candidateDurationMs ?? 0) <= SHORT_TRACK_DURATION_THRESHOLD_MS && !targetQuals.has("clip")) {
    return false;
  }
  if (targetQuals.size !== candQuals.size) return false;
  for (const tag of targetQuals) {
    if (!candQuals.has(tag)) return false;
  }
  if (sig.hasVersionPenalty) {
    const targetRawNorm = normalizeTrackText(params.targetTitle);
    const candRawNorm = normalizeTrackText(params.candidateTitle);
    const severeMismatch = SEVERE_VERSION_PATTERNS.some(
      (pat) => pat.test(candRawNorm) !== pat.test(targetRawNorm)
    );
    if (severeMismatch || !(targetQuals.has("live") && candQuals.has("live"))) {
      return false;
    }
  }
  return true;
}

export function rankAutoUnblockCandidates<T>(
  items: T[],
  extractor: (item: T) => { title: string; artists: string; durationMs?: number; album?: string },
  target: { targetTitle: string; targetArtists: string; expectedDurationMs?: number; targetAlbum?: string }
): Array<{ item: T; score: number }> {
  const expectedDurationMs = target.expectedDurationMs ?? 0;
  const targetAlbum = target.targetAlbum ?? "";
  const request = recordingCredits(target.targetTitle, target.targetArtists);
  const bandVariants = new Set<T>();
  const selected = rankCandidates(items, (item) => {
    const info = extractor(item);
    const credits = recordingCredits(info.title, info.artists);
    if (isBandCreditVariant(request, expectedDurationMs, credits, info.durationMs ?? 0)) {
      bandVariants.add(item);
      return { ...info, title: credits.title, artists: request.artists };
    }
    return { ...info, ...credits };
  }, { ...target, targetTitle: request.title, targetArtists: request.artists }).filter(({ item }) => {
    const info = extractor(item);
    if (isRecordingDurationMismatch(expectedDurationMs, info.durationMs ?? 0)) return false;
    return isAutoUnblockSameVersionCandidate({
      targetTitle: target.targetTitle,
      targetArtists: target.targetArtists,
      expectedDurationMs,
      targetAlbum,
      candidateTitle: info.title,
      candidateArtists: info.artists,
      candidateDurationMs: info.durationMs ?? 0,
      candidateAlbum: info.album ?? "",
    });
  });
  // Exact artist credits always win even if the alternate row was listed first.
  if (bandVariants.size) selected.sort((a, b) => Number(bandVariants.has(a.item)) - Number(bandVariants.has(b.item)));
  return selected;
}

// Only real lookup attempts use the per-source budget. A duplicate or a malformed
// catalog row must not prevent a lower-ranked, matching recording from being tried.
export function distinctPlaybackLookups<T extends Record<string, unknown>>(
  ranked: ReadonlyArray<{ item: T | null | undefined }>,
  source: "kugou" | "gdmusic"
): Array<{ item: T; id: string }> {
  const result: Array<{ item: T; id: string }> = [];
  const seen = new Set<string>();
  const kugou = source === "kugou";
  const valid = kugou ? /^[a-z0-9_-]{1,128}$/ : /^[A-Za-z0-9._~+/=-]{1,160}$/;
  for (const { item } of ranked) {
    if (!item) continue;
    const values = kugou ? [item["320hash"], item.hash] : [item.url_id, item.id];
    for (const value of values) {
      if (typeof value !== "string" && !Number.isSafeInteger(value)) continue;
      const raw = String(value).trim();
      const id = kugou ? raw.toLowerCase() : raw;
      if (!valid.test(id) || /^(?:0+|null|undefined)$/i.test(id)) continue;
      if (!seen.has(id)) {
        seen.add(id);
        result.push({ item, id });
      }
      break;
    }
    if (result.length >= MAX_PROBING_CANDIDATES) break;
  }
  return result;
}

// Kugou often strips the performance label from songname_original. Prefer the
// displayed title when it explicitly identifies a different recording.
export function kugouSearchCandidate(obj: Record<string, unknown> | null | undefined) {
  const original = String(obj?.songname_original || "").trim();
  const displayed = String(obj?.songname || "").trim();
  const labeled = displayed && displayed !== original &&
    (extractVersionQualifierTags(displayed).size > 0 || recordingCredits(displayed, "").guests.length > 0);
  return {
    title: labeled ? displayed : original || displayed || String(obj?.filename || ""),
    artists: String(obj?.singername || ""),
    durationMs: parseDurationToMs(obj?.duration ?? obj?.timelength),
  };
}

function kuwoSearchRid(rec: Record<string, unknown>): string | null {
  if (typeof rec.MUSICRID !== "string" && !Number.isSafeInteger(rec.MUSICRID)) return null;
  const rid = String(rec.MUSICRID).trim().replace(/^MUSIC_/i, "").trim();
  return SAFE_KUWO_RID_REGEX.test(rid) ? rid : null;
}

export function precheckKuwoSearchCandidate(
  obj: unknown,
  expectedDurationMs: number = 0
): { ok: true; rid: string; durationMs: number } | { ok: false; reason: string } {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, reason: "invalid_item" };
  }
  const rec = obj as Record<string, any>;
  const rawRid = kuwoSearchRid(rec);
  if (!rawRid) return { ok: false, reason: "invalid_id" };
  const payInfo =
    rec.payInfo && typeof rec.payInfo === "object" && !Array.isArray(rec.payInfo)
      ? (rec.payInfo as Record<string, any>)
      : null;
  if (
    payInfo &&
    String(payInfo.play ?? "").trim() === "1111" &&
    String(payInfo.listen_fragment ?? "").trim() === "1"
  ) {
    return { ok: false, reason: "listen_fragment_prompt" };
  }
  const rawDur = rec.DURATION ?? rec.duration;
  if (rawDur !== undefined && rawDur !== null && String(rawDur).trim() !== "") {
    if (typeof rawDur === "boolean" || typeof rawDur === "object") {
      return { ok: false, reason: "invalid_duration" };
    }
    const strDur = String(rawDur).trim();
    const clock = /^\d+:[0-5]?\d(?::[0-5]?\d)?$/.test(strDur);
    if (!clock && (!/^\d+(?:\.\d+)?$/.test(strDur) || !Number.isFinite(Number(strDur)))) {
      return { ok: false, reason: "invalid_duration" };
    }
  }
  const durationMs = parseDurationToMs(rawDur);
  if (isKuwoPrimaryDurationMismatch(expectedDurationMs, durationMs)) {
    return { ok: false, reason: "duration_mismatch" };
  }
  return { ok: true, rid: rawRid, durationMs };
}

type KuwoPlaybackTarget = { targetTitle: string; targetArtists: string; expectedDurationMs: number };

export function kuwoCatalogSize(target: KuwoPlaybackTarget): number {
  const artist = compactTrackText(normalizeTrackText(target.targetArtists));
  return target.expectedDurationMs >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS &&
    compactTrackText(normalizeTrackText(target.targetTitle)) && artist && !UNKNOWN_ARTIST_PLACEHOLDERS.has(artist)
    ? KUWO_EXTENDED_CATALOG_SIZE : MAX_SEARCH_CANDIDATES;
}

/** Estimate only after the original size/preview checks. Never lower a probe's own size gate. */
export function resolveKuwoBitrateBps(size: number, durationMs: number): number {
  if (size > 0 && durationMs >= 90_000) {
    const measured = (size * 8000) / durationMs;
    return [128_000, 160_000, 192_000, 224_000, 256_000, 320_000].find(
      (rate) => Math.abs(measured - rate) <= rate * 0.05
    ) ?? 320_000;
  }
  return 320_000;
}

/** Use the rest of the same search page only if the head contains no eligible recording. */
export function selectKuwoPlaybackCandidates(items: unknown[], target: KuwoPlaybackTarget) {
  const blocked = new Set<string>();
  // With no trusted duration a same-name re-recording can win just because the
  // original is preview-only. Use the catalog duration as a veto, never as a URL.
  const referenceDurations = new Set<number>();
  const key = (text: string) => compactTrackText(normalizeTrackText(text));
  const checked = items.slice(0, kuwoCatalogSize(target)).map((item, index) => {
    const pre = precheckKuwoSearchCandidate(item, target.expectedDurationMs);
    const row = item as Record<string, unknown>;
    if (!pre.ok) {
      if (pre.reason === "listen_fragment_prompt") {
        blocked.add(kuwoSearchRid(row)!);
        const name = row.SONGNAME || row.NAME;
        const raw = row.DURATION ?? row.duration;
        if (!target.expectedDurationMs && target.targetArtists && typeof name === "string" &&
            typeof row.ARTIST === "string" && key(name) === key(target.targetTitle) &&
            key(row.ARTIST) === key(target.targetArtists) && (typeof raw === "number" || typeof raw === "string")) {
          const duration = parseDurationToMs(raw);
          if (duration >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS) referenceDurations.add(duration);
        }
      }
      return null;
    }
    const title = typeof row.SONGNAME === "string" && row.SONGNAME.trim() ? row.SONGNAME : row.NAME;
    if (typeof title !== "string" || typeof row.ARTIST !== "string") return null;
    return { index, rid: pre.rid, title, artists: row.ARTIST, durationMs: pre.durationMs };
  });
  const valid = checked.filter((x) => x !== null).filter((x) => !blocked.has(x.rid) &&
    (!referenceDurations.size || [...referenceDurations].some(
      (dt) => x.durationMs > 0 && !isKuwoPrimaryDurationMismatch(dt, x.durationMs)
    )));
  const head = valid.filter((x) => x.index < MAX_SEARCH_CANDIDATES);
  const selected = rankAutoUnblockCandidates(head, (x) => x, target);
  if (selected.length === 0) {
    // No extra network request, and no extra media probes. Late results require known, close
    // duration as well as the same title, performers and version. Never reuse a rejected head ID.
    const seen = new Set(head.map((x) => x.rid));
    const tail = valid.filter((x) =>
      x.index >= MAX_SEARCH_CANDIDATES && !seen.has(x.rid) && x.durationMs > 0 &&
      Math.abs(x.durationMs - target.expectedDurationMs) <= TRUSTED_DURATION_DIFF_MS &&
      isAutoUnblockSameVersionCandidate({
        ...target, candidateTitle: x.title, candidateArtists: x.artists, candidateDurationMs: x.durationMs,
      })
    );
    selected.push(...rankAutoUnblockCandidates(tail, (x) => x, target));
  }
  const distinct = new Set<string>();
  for (const { item } of selected) {
    distinct.add(item.rid);
    if (distinct.size === MAX_PROBING_CANDIDATES) break;
  }
  return [...distinct];
}

export function decodeExternalTrackIdServer(
  rawId: string
): { provider: "joox" | "migu" | "qq" | "generic"; rawId: string } | null {
  const match = /^ext_(joox|migu|qq|generic)_([A-Za-z0-9_-]{1,160})$/.exec(String(rawId || "").trim());
  if (!match) return null;
  const provider = match[1] as "joox" | "migu" | "qq" | "generic";
  try {
    let b64 = match[2].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    return decoded ? { provider, rawId: decoded } : null;
  } catch {
    return null;
  }
}

const GDSTUDIO_REQUEST_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9",
  Referer: "https://music.gdstudio.xyz/",
  Origin: "https://music.gdstudio.xyz",
};

async function fetchGdStudioJson(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  dnsLookup?: SafeFetchOptions["dnsLookup"]
): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) return null;
    try {
      const tSig = AbortSignal.timeout(timeoutMs);
      const reqSig = signal ? AbortSignal.any([tSig, signal]) : tSig;
      const resp = await safeFetchWithRedirects(
        url,
        { headers: GDSTUDIO_REQUEST_HEADERS, signal: reqSig },
        { allowedSuffixes: OUTBOUND_AUDIO_ALLOWED_DOMAINS, fetchImpl, dnsLookup }
      );
      if ((resp.status === 503 || resp.status === 429) && attempt < 2) {
        await resp.body?.cancel?.().catch(() => {});
        await new Promise((r) => setTimeout(r, attempt === 0 ? 550 : 950));
        continue;
      }
      if (!resp.ok) return null;
      return await resp.json().catch(() => null);
    } catch {
      if (signal?.aborted) return null;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 550 : 950));
        continue;
      }
      return null;
    }
  }
  return null;
}

export async function raceSourcesWithMaxConcurrency<T>(
  sources: string[],
  runSource: (source: string, signal: AbortSignal) => Promise<T | null>,
  options: { maxConcurrency?: number; signal?: AbortSignal } = {}
): Promise<T | null> {
  const maxConcurrency = Math.max(1, Math.min(2, options.maxConcurrency ?? MAX_CONCURRENT_SOURCES));
  if (sources.length === 0 || options.signal?.aborted) return null;

  return new Promise<T | null>((resolve) => {
    let settled = false;
    let nextIdx = 0;
    let inFlight = 0;
    const activeControllers = new Set<AbortController>();

    const abortAllActive = (except?: AbortController) => {
      for (const ctrl of activeControllers) {
        if (ctrl !== except && !ctrl.signal.aborted) {
          ctrl.abort();
        }
      }
    };

    const onExternalAbort = () => {
      if (settled) return;
      settled = true;
      abortAllActive();
      resolve(null);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        resolve(null);
        return;
      }
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const cleanupExternalListener = () => {
      options.signal?.removeEventListener("abort", onExternalAbort);
    };

    const pump = () => {
      if (settled) return;
      while (!settled && inFlight < maxConcurrency && nextIdx < sources.length) {
        const src = sources[nextIdx++]!;
        const ctrl = new AbortController();
        activeControllers.add(ctrl);
        inFlight++;

        Promise.resolve()
          .then(() => runSource(src, ctrl.signal))
          .then((res) => {
            activeControllers.delete(ctrl);
            inFlight--;
            if (settled) return;
            if (res !== null && !ctrl.signal.aborted && !options.signal?.aborted) {
              settled = true;
              abortAllActive(ctrl);
              cleanupExternalListener();
              resolve(res);
              return;
            }
            if (nextIdx < sources.length) {
              pump();
            } else if (inFlight === 0) {
              settled = true;
              cleanupExternalListener();
              resolve(null);
            }
          })
          .catch(() => {
            activeControllers.delete(ctrl);
            inFlight--;
            if (settled) return;
            if (nextIdx < sources.length) {
              pump();
            } else if (inFlight === 0) {
              settled = true;
              cleanupExternalListener();
              resolve(null);
            }
          });
      }
      if (!settled && inFlight === 0 && nextIdx >= sources.length) {
        settled = true;
        cleanupExternalListener();
        resolve(null);
      }
    };

    pump();
  });
}

interface ResolvedUnblockTrack {
  url: string;
  br: number;
  size: number;
  platform: string;
  source: string;
  verified: boolean;
}

interface VerifiedCacheEntry {
  value: ResolvedUnblockTrack;
  expiresAt: number;
}

const verifiedUnblockCache = new Map<string, VerifiedCacheEntry>();
const MAX_VERIFIED_UNBLOCK_CACHE_ENTRIES = 300;
const RECENT_STRICT_PROBE_TTL_MS = 3_000;
const MAX_RECENT_STRICT_PROBES = 8;
const recentStrictProbes = new Map<string, number>();

function makeRecentStrictProbeKey(url: string, durationMs: number, bitrateBps: number): string {
  const normBr = bitrateBps > 0 ? (bitrateBps < 2000 ? bitrateBps * 1000 : bitrateBps) : 0;
  return `${url}|${Math.max(0, Math.round(durationMs))}|${Math.round(normBr)}`;
}

function recordRecentStrictProbe(url: string, durationMs: number, bitrateBps: number, nowMs: number): void {
  for (const [k, ts] of recentStrictProbes) {
    const age = nowMs - ts;
    if (age < 0 || age >= RECENT_STRICT_PROBE_TTL_MS) {
      recentStrictProbes.delete(k);
    }
  }
  const key = makeRecentStrictProbeKey(url, durationMs, bitrateBps);
  recentStrictProbes.delete(key);
  if (recentStrictProbes.size >= MAX_RECENT_STRICT_PROBES) {
    const oldest = recentStrictProbes.keys().next().value;
    if (oldest !== undefined) recentStrictProbes.delete(oldest);
  }
  recentStrictProbes.set(key, nowMs);
}

function isHighRiskUnblockAudioUrl(rawUrl: string, sourceKey?: string): boolean {
  if (sourceKey === "migu" || sourceKey === "kuwo") return true;
  try {
    const host = new URL(rawUrl).hostname.replace(/\.+$/, "").toLowerCase();
    return (
      host === "app.pd.nf.migu.cn" ||
      host === "migu.cn" ||
      host.endsWith(".migu.cn") ||
      host === "kuwo.cn" ||
      host.endsWith(".kuwo.cn") ||
      host.includes("kwcdn")
    );
  } catch {
    return false;
  }
}

export function resetVerifiedUnblockCacheForTests(): void {
  verifiedUnblockCache.clear();
  recentStrictProbes.clear();
}

function getCachedVerifiedUnblock(key: string, nowMs: number): ResolvedUnblockTrack | null {
  const entry = verifiedUnblockCache.get(key);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    verifiedUnblockCache.delete(key);
    return null;
  }
  return { ...entry.value };
}

function setCachedVerifiedUnblock(key: string, value: ResolvedUnblockTrack, nowMs: number): void {
  if (!value.verified) return;
  if (verifiedUnblockCache.size >= MAX_VERIFIED_UNBLOCK_CACHE_ENTRIES) {
    const oldestKey = verifiedUnblockCache.keys().next().value;
    if (oldestKey !== undefined) verifiedUnblockCache.delete(oldestKey);
  }
  verifiedUnblockCache.set(key, {
    value: { ...value },
    expiresAt: nowMs + VERIFIED_URL_CACHE_TTL_MS,
  });
}

function convertSingleQuotedJsonServer(raw: string): string {
  let out = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inDouble) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (escaped) {
        out += ch === "'" ? "'" : `\\${ch}`;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        out += '\\"';
      } else if (ch === "'") {
        let j = i + 1;
        while (j < raw.length && /\s/.test(raw[j]!)) j++;
        const next = j < raw.length ? raw[j] : null;
        if (next === null || next === "," || next === ":" || next === "}" || next === "]") {
          inSingle = false;
          out += '"';
        } else {
          out += "'";
        }
      } else {
        out += ch;
      }
    } else if (ch === '"') {
      inDouble = true;
      out += ch;
    } else if (ch === "'") {
      inSingle = true;
      out += '"';
    } else {
      out += ch;
    }
  }
  return out;
}

async function fetchAllowlistedTextServer(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  dnsLookup?: SafeFetchOptions["dnsLookup"]
): Promise<string | null> {
  if (signal?.aborted) return null;
  try {
    const tSig = AbortSignal.timeout(timeoutMs);
    const reqSig = signal ? AbortSignal.any([tSig, signal]) : tSig;
    const resp = await safeFetchWithRedirects(
      url,
      { headers, signal: reqSig },
      { allowedSuffixes: OUTBOUND_AUDIO_ALLOWED_DOMAINS, fetchImpl, dnsLookup }
    );
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      return null;
    }
    return await readBoundedTextResponse(resp, 4 * 1024 * 1024);
  } catch {
    return null;
  }
}

export async function handleMusicProbe(
  params: Record<string, any>,
  corsHeaders: Record<string, string>,
  runtimeOpts: {
    clockMs?: () => number;
    desktopProbe?: boolean;
    fetchImpl?: typeof fetch;
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {}
): Promise<Response> {
  const rawUrl = String(params.url || "").trim();
  if (!validateStrictProbeUrlSyntax(rawUrl)) {
    return Response.json(
      { code: 200, ok: false, reason: "invalid-url" },
      { status: 200, headers: corsHeaders }
    );
  }
  const expectedDurationMs = Number(params.dt || params.duration || 0) || 0;
  const bitrateBps = Number(params.br || 0) || 0;
  const nowMs = (runtimeOpts.clockMs ?? Date.now)();
  const bridgeKey = makeRecentStrictProbeKey(rawUrl, expectedDurationMs, bitrateBps);
  const checkedAt = recentStrictProbes.get(bridgeKey);
  if (checkedAt !== undefined) {
    recentStrictProbes.delete(bridgeKey);
    if (nowMs - checkedAt >= 0 && nowMs - checkedAt < RECENT_STRICT_PROBE_TTL_MS) {
      return Response.json(
        { code: 200, ok: true },
        { status: 200, headers: corsHeaders }
      );
    }
  }
  let timedOut = false;
  const ok = await checkAudioUrlReachable(rawUrl, {
    expectedDurationMs,
    bitrateBps,
    timeoutMs: PROBE_HTTP_TIMEOUT_MS,
    strictProbeEndpoint: true,
    desktopProbe: runtimeOpts.desktopProbe,
    onProbeTimeout: () => { timedOut = true; },
    fetchImpl: runtimeOpts.fetchImpl,
    dnsLookup: runtimeOpts.dnsLookup,
  });
  return Response.json(
    { code: 200, ok, ...(timedOut && runtimeOpts.desktopProbe ? { reason: 'timeout' } : {}) },
    { status: 200, headers: corsHeaders }
  );
}

export async function handleMusicUnblock(
  params: Record<string, any>,
  corsHeaders: Record<string, string>,
  runtimeOpts: {
    clockMs?: () => number;
    fetchImpl?: typeof fetch;
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    customSourceRunner?: (source: string, signal: AbortSignal) => Promise<ResolvedUnblockTrack | null>;
    deadlineSignal?: AbortSignal;
  } = {}
): Promise<Response> {
  const clockMs = runtimeOpts.clockMs ?? (() => Date.now());
  const id = String(params.id || "").trim();
  const isNumericId = /^\d{1,16}$/.test(id);
  const decodedExt = decodeExternalTrackIdServer(id);
  const externalSourceParam = String(params.externalSource || "").trim().toLowerCase();
  const externalSource =
    externalSourceParam === "joox" ||
    externalSourceParam === "migu" ||
    externalSourceParam === "qq" ||
    externalSourceParam === "generic"
      ? externalSourceParam
      : decodedExt?.provider || "";
  const externalId = String(params.externalId || "").trim().slice(0, 160) || decodedExt?.rawId || "";
  const hasExternalRequest =
    Boolean(externalSource) && (Boolean(externalId) || Boolean(String(params.name || "").trim()));
  const skipProbe = params.skipProbe === true || params.skipProbe === "true" || params.skipProbe === "1";
  const forceRefresh = params.refresh === true || params.refresh === "true" || params.refresh === "1";

  if (!isNumericId && !hasExternalRequest && !String(params.name || "").trim()) {
    return Response.json(
      { code: 400, message: "Invalid song id", data: null },
      { status: 400, headers: corsHeaders }
    );
  }

  let songName = String(params.name || "").trim().slice(0, 80);
  let artistName = String(params.artist || "").trim().slice(0, 80);
  let expectedDurationMs = Number(params.dt || params.duration || 0) || 0;

  if (isNumericId && (!songName || expectedDurationMs <= 0) && !runtimeOpts.customSourceRunner) {
    try {
      const anonCookie = await ensureAnonymousCookie();
      const detail = await ncmApi.song_detail({
        ids: id,
        cookie: anonCookie,
        realIP: DEFAULT_CN_IP,
      });
      const song = detail?.body?.songs?.[0];
      if (song) {
        if (!songName) {
          songName = String(song.name || "").slice(0, 80);
        }
        if (!artistName) {
          artistName = Array.isArray(song.ar)
            ? song.ar.map((a: any) => a.name).join(" ").slice(0, 80)
            : "";
        }
        if (expectedDurationMs <= 0 && Number(song.dt) > 0) {
          expectedDurationMs = Number(song.dt);
        }
      }
    } catch {
      // continue to direct lookup
    }
  }

  const rawSources = String(params.sources || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const configuredSources = rawSources.length > 0 ? rawSources : [...DEFAULT_UNBLOCK_SOURCES];
  const keyword = `${songName} ${artistName}`.trim();
  const normalizedSources = Array.from(
    new Set(
      configuredSources
        .map((s) => (s === "qq" || s === "joox" ? "gdmusic" : s))
        .filter((s) => {
          if (s === "pyncmd") return isNumericId;
          if (s === "gdmusic") return Boolean(keyword) || (externalSource === "joox" && Boolean(externalId));
          if (s === "migu" || s === "kugou" || s === "kuwo") return Boolean(keyword);
          return Boolean(runtimeOpts.customSourceRunner);
        })
    )
  );

  const durationBucket = expectedDurationMs > 0 ? Math.round(expectedDurationMs / 1000) : 0;
  const cacheKey = `${id}|${externalSource}|${externalId}|${normalizeTrackText(songName)}|${normalizeTrackText(artistName)}|${durationBucket}|${normalizedSources.join(",")}`;
  if (!skipProbe && !forceRefresh) {
    const cached = getCachedVerifiedUnblock(cacheKey, clockMs());
    if (cached) {
      return Response.json(
        { code: 200, message: "success", data: { ...cached, fromCache: true } },
        { status: 200, headers: corsHeaders }
      );
    }
  }

  const validateCandidateUrl = async (
    rawUrl: string,
    brBps: number,
    signal: AbortSignal,
    opts: {
      sourceKey?: string;
      probedUrls?: Set<string>;
    } = {}
  ): Promise<{ url: string; verified: boolean; totalBytes: number | null; strictProbed: boolean } | null> => {
    const trimmed = String(rawUrl || "").replace(/\\/g, "").trim();
    if (!trimmed || !trimmed.startsWith("http")) return null;
    const upgraded = trimmed.replace(/^http:\/\/([^/]*\.126\.net\/)/i, "https://$1");
    if (isSuspiciousKuwoPlaceholderUrl(upgraded)) return null;
    if (opts.probedUrls) {
      if (opts.probedUrls.has(upgraded)) return null;
      opts.probedUrls.add(upgraded);
    }
    const mustForceProbe = isHighRiskUnblockAudioUrl(upgraded, opts.sourceKey);
    if (skipProbe && !mustForceProbe) {
      return { url: upgraded, verified: false, totalBytes: null, strictProbed: false };
    }
    const useStrictSyntax = Boolean(
      skipProbe && mustForceProbe && validateStrictProbeUrlSyntax(upgraded) !== null
    );
    if (useStrictSyntax) {
      for (const k of recentStrictProbes.keys()) {
        if (k.startsWith(`${upgraded}|`)) recentStrictProbes.delete(k);
      }
    }
    let observedTotalBytes: number | null = null;
    const ok = await checkAudioUrlReachable(upgraded, {
      expectedDurationMs,
      bitrateBps: brBps,
      timeoutMs: PROBE_HTTP_TIMEOUT_MS,
      signal,
      strictProbeEndpoint: useStrictSyntax,
      requireTrusted200: opts.sourceKey === "migu" || isMiguAudioHost(upgraded),
      fetchImpl: runtimeOpts.fetchImpl,
      dnsLookup: runtimeOpts.dnsLookup,
      onProbeResult: (info) => {
        observedTotalBytes = info.totalBytes;
      },
    });
    if (!ok || signal.aborted) return null;
    return {
      url: upgraded,
      verified: true,
      totalBytes: observedTotalBytes,
      strictProbed: useStrictSyntax,
    };
  };

  const tryGdMusic = async (
    source: string,
    trackId: string,
    br: string,
    signal: AbortSignal
  ): Promise<{ url: string; br: number; size: number; verified: boolean } | null> => {
    const json: any = await fetchGdStudioJson(
      `https://music-api.gdstudio.xyz/api.php?types=url&source=${encodeURIComponent(source)}&id=${encodeURIComponent(trackId)}&br=${encodeURIComponent(br)}`,
      3800,
      signal,
      runtimeOpts.fetchImpl,
      runtimeOpts.dnsLookup
    );
    const rawAudioUrl = typeof json?.url === "string" ? json.url.trim() : "";
    const resolvedBr = (Number(json?.br) || Number(br) || 320) * 1000;
    const checked = await validateCandidateUrl(rawAudioUrl, resolvedBr, signal, { sourceKey: "gdmusic" });
    if (!checked) return null;
    return {
      url: checked.url,
      br: resolvedBr,
      size: Number(json?.size) || 0,
      verified: checked.verified,
    };
  };

  const resolveSingleSource = async (
    sourceKey: string,
    signal: AbortSignal
  ): Promise<ResolvedUnblockTrack | null> => {
    if (signal.aborted) return null;
    if (runtimeOpts.customSourceRunner) {
      return runtimeOpts.customSourceRunner(sourceKey, signal);
    }
    const defaultHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    };

    if (sourceKey === "pyncmd") {
      if (!isNumericId) return null;
      const hit =
        (await tryGdMusic("netease", id, "999", signal)) ||
        (await tryGdMusic("netease", id, "320", signal));
      if (!hit) return null;
      return {
        url: hit.url,
        br: hit.br,
        size: hit.size,
        platform: "pyncmd",
        source: "pyncmd",
        verified: hit.verified,
      };
    }

    if (sourceKey === "gdmusic") {
      if (externalSource === "joox" && externalId) {
        const direct = await tryGdMusic("joox", externalId, "320", signal);
        if (direct) {
          return {
            url: direct.url,
            br: direct.br,
            size: direct.size,
            platform: "gdmusic:joox",
            source: "gdmusic-joox",
            verified: direct.verified,
          };
        }
      }
      if (!keyword) return null;
      for (const source of ["joox", "netease"]) {
        if (signal.aborted) return null;
        const list: any = await fetchGdStudioJson(
          `https://music-api.gdstudio.xyz/api.php?types=search&source=${source}&name=${encodeURIComponent(keyword)}&count=${MAX_SEARCH_CANDIDATES}&pages=1`,
          3800,
          signal,
          runtimeOpts.fetchImpl,
          runtimeOpts.dnsLookup
        );
        if (!Array.isArray(list) || list.length === 0) continue;
        const ranked = rankAutoUnblockCandidates(
          list,
          (matched: any) => ({
            title: String(matched?.name || ""),
            artists: Array.isArray(matched?.artist)
              ? matched.artist
                  .map((a: any) => (typeof a === "string" ? a : a?.name || ""))
                  .filter(Boolean)
                  .join(" ")
              : String(matched?.artist || ""),
            durationMs: parseDurationToMs(matched?.duration ?? matched?.dt ?? matched?.time),
          }),
          { targetTitle: songName, targetArtists: artistName, expectedDurationMs }
        );
        for (const { id: trackId } of distinctPlaybackLookups(ranked, "gdmusic")) {
          if (signal.aborted) return null;
          const resolved = await tryGdMusic(source, trackId, source === "joox" ? "320" : "999", signal);
          if (resolved) {
            return {
              url: resolved.url,
              br: resolved.br,
              size: resolved.size,
              platform: `gdmusic:${source}`,
              source: `gdmusic-${source}`,
              verified: resolved.verified,
            };
          }
        }
      }
      return null;
    }

    if (sourceKey === "migu") {
      if (!keyword) return null;
      const searchUrl = `https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=${encodeURIComponent(keyword)}&pageNo=1&pageSize=${MAX_SEARCH_CANDIDATES}&searchSwitch=%7B%22song%22%3A1%7D`;
      const searchText = await fetchAllowlistedTextServer(
        searchUrl,
        { ...defaultHeaders, Referer: "https://m.music.migu.cn/", channel: "0140210" },
        3500,
        signal,
        runtimeOpts.fetchImpl,
        runtimeOpts.dnsLookup
      );
      if (!searchText) return null;
      const root = parseJsonObjectLenient(searchText);
      if (
        !root ||
        root.success === false ||
        (root.code !== undefined &&
          root.code !== null &&
          String(root.code).trim() !== "" &&
          !/^(?:0+|200)$/.test(String(root.code).trim()))
      ) {
        return null;
      }
      const list = Array.isArray(root?.songResultData?.result) ? root.songResultData.result : [];
      if (list.length === 0) return null;
      const ranked = rankAutoUnblockCandidates(
        list,
        (obj: any) => ({
          title: String(obj?.name || obj?.songName || ""),
          artists: extractMiguCandidateArtists(obj),
          durationMs: parseDurationToMs(
            obj?.duration ?? obj?.length ?? obj?.songTime ?? obj?.timeLength ?? obj?.playTime
          ),
        }),
        { targetTitle: songName, targetArtists: artistName, expectedDurationMs }
      );
      const probedMiguIds = new Set<string>();
      const probedUrls = new Set<string>();
      for (const { item: obj } of ranked) {
        if (signal.aborted) return null;
        const pre = precheckMiguSearchCandidate(obj, expectedDurationMs);
        if (!pre.ok) continue;
        const idPairKey = `${pre.copyrightId}|${pre.contentId}`;
        if (probedMiguIds.has(idPairKey)) continue;
        if (probedMiguIds.size >= MAX_PROBING_CANDIDATES) break;
        probedMiguIds.add(idPairKey);

        const infoText = await fetchAllowlistedTextServer(
          `https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=${encodeURIComponent(pre.copyrightId)}&resourceType=2`,
          defaultHeaders,
          3500,
          signal,
          runtimeOpts.fetchImpl,
          runtimeOpts.dnsLookup
        );
        if (signal.aborted) return null;
        const infoRoot = infoText ? parseJsonObjectLenient(infoText) : null;
        const plan = buildMiguGuestPlaybackPlan({
          searchItem: obj,
          infoRoot,
          expectedDurationMs,
        });
        if (!plan.ok) continue;

        for (const candSpec of plan.candidates) {
          if (signal.aborted) return null;
          const checked = await validateCandidateUrl(candSpec.url, candSpec.probeBitrateBps, signal, {
            sourceKey: "migu",
            probedUrls,
          });
          if (!checked) continue;
          const actualBr = resolveMeasuredMiguBitrateBps({
            totalBytes: checked.totalBytes,
            durationMs: plan.resolvedDurationMs || expectedDurationMs,
            pqSize: plan.pqSize,
            hqSize: plan.hqSize,
            fallbackBitrateBps: candSpec.reportedBitrateBps,
          });
          const actualSize =
            checked.totalBytes !== null && checked.totalBytes > 0
              ? checked.totalBytes
              : candSpec.expectedSize;
          if (skipProbe && checked.strictProbed && !signal.aborted) {
            recordRecentStrictProbe(checked.url, expectedDurationMs, actualBr, clockMs());
          }
          return {
            url: checked.url,
            br: actualBr,
            size: actualSize,
            platform: "migu",
            source: "migu",
            verified: checked.verified,
          };
        }
      }
      return null;
    }

    if (sourceKey === "kugou") {
      if (!keyword) return null;
      const searchUrl = `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=${MAX_SEARCH_CANDIDATES}&showtype=1`;
      const searchText = await fetchAllowlistedTextServer(
        searchUrl,
        defaultHeaders,
        3500,
        signal,
        runtimeOpts.fetchImpl,
        runtimeOpts.dnsLookup
      );
      if (!searchText) return null;
      const root = parseJsonObjectLenient(searchText);
      const list = Array.isArray(root?.data?.info) ? root.data.info : [];
      const ranked = rankAutoUnblockCandidates(
        list,
        kugouSearchCandidate,
        { targetTitle: songName, targetArtists: artistName, expectedDurationMs }
      );
      const probedUrls = new Set<string>();
      for (const { item: obj, id: hash } of distinctPlaybackLookups(ranked, "kugou")) {
        if (signal.aborted) return null;
        const albumId = String(obj?.album_id ?? "").trim();
        const playText = await fetchAllowlistedTextServer(
          `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(hash)}&album_id=${encodeURIComponent(albumId)}&mid=1`,
          { ...defaultHeaders, Cookie: "kg_mid=2333; kg_dfid=2333" },
          3500,
          signal,
          runtimeOpts.fetchImpl,
          runtimeOpts.dnsLookup
        );
        const playRoot = playText ? parseJsonObjectLenient(playText) : null;
        const pData = playRoot?.data;
        const chosen = String(pData?.play_url || pData?.play_backup_url || "").trim();
        const brBps = (Number(pData?.bitrate) || 320) * 1000;
        const checked = await validateCandidateUrl(chosen, brBps, signal, {
          sourceKey: "kugou",
          probedUrls,
        });
        if (checked) {
          if (skipProbe && checked.strictProbed && !signal.aborted) {
            recordRecentStrictProbe(checked.url, expectedDurationMs, brBps, clockMs());
          }
          return {
            url: checked.url,
            br: brBps,
            size: Number(pData?.filesize) || 0,
            platform: "kugou",
            source: "kugou",
            verified: checked.verified,
          };
        }
      }
      return null;
    }

    if (sourceKey === "kuwo") {
      if (!keyword) return null;
      const target = { targetTitle: songName, targetArtists: artistName, expectedDurationMs };
      const searchUrl = `https://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=${kuwoCatalogSize(target)}`;
      const searchText = await fetchAllowlistedTextServer(
        searchUrl,
        defaultHeaders,
        3500,
        signal,
        runtimeOpts.fetchImpl,
        runtimeOpts.dnsLookup
      );
      if (!searchText) return null;
      const root =
        parseJsonObjectLenient(searchText) ||
        parseJsonObjectLenient(convertSingleQuotedJsonServer(searchText));
      const list = Array.isArray(root?.abslist) ? root.abslist : [];
      const rids = selectKuwoPlaybackCandidates(list, target);
      const probedUrls = new Set<string>();
      const checkedKuwoTrack = async (url: string) => {
        // Keep the original size/preview checks. Only infer the displayed bitrate after verification.
        const requested = 320_000;
        const media = await validateCandidateUrl(url, requested, signal, { sourceKey: "kuwo", probedUrls });
        if (!media || signal.aborted) return null;
        const size = media.totalBytes ?? 0;
        const br = resolveKuwoBitrateBps(size, expectedDurationMs);
        if (skipProbe && media.strictProbed) {
          recordRecentStrictProbe(media.url, expectedDurationMs, br, clockMs());
        }
        return { url: media.url, br, size, platform: "kuwo", source: "kuwo", verified: media.verified };
      };
      for (const rid of rids) {
        if (signal.aborted) return null;

        const urlText = await fetchAllowlistedTextServer(
          `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3`,
          defaultHeaders,
          3500,
          signal,
          runtimeOpts.fetchImpl,
          runtimeOpts.dnsLookup
        );
        const urlJson = urlText ? parseJsonObjectLenient(urlText) : null;
        const checkedPrimary = await checkedKuwoTrack(String(urlJson?.url || ""));
        if (checkedPrimary) return checkedPrimary;
        if (signal.aborted) return null;
        const altText = await fetchAllowlistedTextServer(
          `https://www.kuwo.cn/api/v1/www/music/playUrl?mid=${encodeURIComponent(rid)}&type=music&httpsStatus=1&br=320kmp3`,
          { ...defaultHeaders, Referer: "https://www.kuwo.cn/" },
          3500,
          signal,
          runtimeOpts.fetchImpl,
          runtimeOpts.dnsLookup
        );
        const altJson = altText ? parseJsonObjectLenient(altText) : null;
        const checkedAlt = await checkedKuwoTrack(String(altJson?.data?.url || ""));
        if (checkedAlt) return checkedAlt;
      }
      return null;
    }

    return null;
  };

  // JOOX 全网曲库直连 ID：若启用了 gdmusic，确保优先排在竞速最前
  const orderedRaceSources =
    externalSource === "joox" && externalId && normalizedSources.includes("gdmusic")
      ? ["gdmusic", ...normalizedSources.filter((s) => s !== "gdmusic")]
      : normalizedSources;

  if (['gdmusic', 'pyncmd'].includes(orderedRaceSources[0]) &&
      ['gdmusic', 'pyncmd'].includes(orderedRaceSources[1])) {
    const other = orderedRaceSources.findIndex(key => ['migu', 'kugou', 'kuwo'].includes(key));
    if (other > 1) orderedRaceSources.splice(1, 0, ...orderedRaceSources.splice(other, 1));
  }
  const totalSignal = runtimeOpts.deadlineSignal ?? AbortSignal.timeout(6500);
  const winner = await raceSourcesWithMaxConcurrency(
    orderedRaceSources,
    (src, sig) => resolveSingleSource(src, sig),
    { maxConcurrency: MAX_CONCURRENT_SOURCES, signal: totalSignal }
  );

  if (winner) {
    if (!skipProbe && winner.verified === true) {
      setCachedVerifiedUnblock(cacheKey, winner, clockMs());
    }
    return Response.json(
      { code: 200, message: "success", data: winner },
      { status: 200, headers: corsHeaders }
    );
  }

  return Response.json(
    totalSignal.aborted
      ? { code: 504, reason: "timeout", message: "音源请求超时", data: null }
      : { code: 404, message: "未能解析到可用音源", data: null },
    { status: 200, headers: corsHeaders }
  );
}

const BIND_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const BILIBILI_WHITELIST_KEYS = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"] as const;
const QQ_COOKIE_WHITELIST = [
  "uin",
  "p_uin",
  "qm_keyst",
  "qqmusic_key",
  "p_skey",
  "skey",
  "pt4_token",
  "tmeLoginType",
  "euin",
] as const;
const QQ_AUTH_KEYS = new Set(["qm_keyst", "qqmusic_key", "p_skey", "skey", "pt4_token"]);

function upgradeExternalHttps(url: unknown): string {
  const raw = typeof url === "string" ? url.trim() : "";
  if (!raw) return "";
  if (raw.startsWith("http://")) return `https://${raw.slice(7)}`;
  if (raw.startsWith("//")) return `https:${raw}`;
  return raw;
}

function getSetCookieHeaders(headers: Headers): string[] {
  const anyHeaders = headers as any;
  if (typeof anyHeaders.getSetCookie === "function") {
    return anyHeaders.getSetCookie() as string[];
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function parseRawCookiesIntoJar(
  setCookies: string[],
  existingCookie?: string
): Record<string, string> {
  const jar: Record<string, string> = {};
  if (existingCookie) {
    for (const part of existingCookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k && v) jar[k] = v;
    }
  }
  for (const raw of setCookies) {
    const first = raw.split(";")[0]?.trim() || "";
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const k = first.slice(0, idx).trim();
    const v = first.slice(idx + 1).trim();
    if (k && v && v.toLowerCase() !== "deleted") jar[k] = v;
  }
  return jar;
}

function filterJarByKeys(jar: Record<string, string>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const foundKey = Object.keys(jar).find((jk) => jk.toLowerCase() === k.toLowerCase());
    if (foundKey && jar[foundKey]) out[k] = jar[foundKey];
  }
  return out;
}

function formatJarCookie(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function normalizeBindQqUin(raw: unknown): string {
  const clean = String(raw || "")
    .trim()
    .replace(/^[oq]+/i, "")
    .replace(/^0+/, "");
  return /^\d{5,15}$/.test(clean) ? clean : "";
}

function computeBindQqPtqrToken(qrsig: string): number {
  let e = 0;
  for (let i = 0; i < qrsig.length; i++) {
    e += (e << 5) + qrsig.charCodeAt(i);
  }
  return e & 2147483647;
}

export function sanitizeBilibiliCookie(raw: unknown): string {
  const text = String(raw || "").trim();
  if (!text) return "";
  const cleaned = text.replace(/[\r\n]/g, "");
  const jar = filterJarByKeys(parseRawCookiesIntoJar([], cleaned), BILIBILI_WHITELIST_KEYS);
  return formatJarCookie(jar);
}

function extractBindPtuiCbArgs(rawText: string): string[] | null {
  const text = String(rawText || "");
  const startIdx = text.indexOf("ptuiCB(");
  if (startIdx < 0) return null;
  let i = startIdx + "ptuiCB(".length;
  const args: string[] = [];
  let inQuote = false;
  let escaped = false;
  let current = "";
  let sawQuote = false;

  while (i < text.length) {
    const ch = text[i];
    if (inQuote) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "'") {
        inQuote = false;
        args.push(current);
        current = "";
      } else {
        current += ch;
      }
    } else {
      if (ch === "'") {
        inQuote = true;
        sawQuote = true;
        current = "";
      } else if (ch === ")") {
        return sawQuote ? args : null;
      }
    }
    i++;
  }
  return null;
}

export function parseBindQqPtuiCB(rawText: string): {
  status: string;
  code: string;
  redirectUrl: string;
  nickname: string;
  message: string;
} {
  const args = extractBindPtuiCbArgs(rawText);
  if (!args) {
    return {
      status: "risk_control",
      code: "invalid",
      redirectUrl: "",
      nickname: "",
      message: "QQ 安全校验暂未放行扫码，建议使用下方「手动粘贴 QQ 音乐 Cookie」完成绑定",
    };
  }
  const code = String(args[0] || "").trim();
  const redirectUrl = String(args[2] || "").trim();
  const msg = String(args[4] || "").trim();
  const nickname = String(args[5] || "").trim();
  switch (code) {
    case "66":
      return { status: "waiting", code, redirectUrl: "", nickname: "", message: "等待使用手机 QQ 扫码" };
    case "67":
      return { status: "scanned", code, redirectUrl: "", nickname, message: "已扫码，请在手机 QQ 上确认授权" };
    case "65":
      return { status: "expired", code, redirectUrl: "", nickname: "", message: "二维码已失效，请点击刷新" };
    case "68":
      return { status: "rejected", code, redirectUrl: "", nickname: "", message: "您已在手机 QQ 中取消授权" };
    case "0":
      return { status: "confirmed", code, redirectUrl, nickname, message: "QQ 扫码成功，正在完成凭据授权" };
    default:
      return {
        status: "risk_control",
        code: code || "unknown",
        redirectUrl: "",
        nickname: "",
        message: msg
          ? `QQ 登录暂受风控限制（${msg}），建议使用下方「手动粘贴 Cookie」完成绑定`
          : "QQ 安全校验暂未放行扫码，建议使用下方「手动粘贴 Cookie」完成绑定",
      };
  }
}

async function renderQrPngDataUrl(text: string): Promise<string> {
  try {
    const qrMod = require("qrcode");
    return await qrMod.toDataURL(text, { margin: 2, width: 280 });
  } catch {
    return "";
  }
}

async function readBoundedJsonResponse(
  resp: Response,
  maxBytes: number = MAX_BIND_RESPONSE_BYTES
): Promise<any> {
  const text = await readBoundedTextResponse(resp, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function readBoundedBinaryResponse(
  resp: Response,
  maxBytes: number = MAX_BIND_QR_IMAGE_BYTES
): Promise<Buffer> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error("Response exceeded maximum allowed size");
    }
    return Buffer.from(ab);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("Response exceeded maximum allowed size");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

async function fetchBilibiliAuthSafe(
  rawUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  return safeFetchWithRedirects(
    rawUrl,
    { ...init, signal: init.signal ?? AbortSignal.timeout(12_000) },
    {
      allowedSuffixes: BILIBILI_AUTH_ALLOWED_DOMAINS,
      requireHttps: true,
      maxRedirects: 3,
    }
  );
}

async function fetchQqAuthSafe(
  rawUrl: string,
  init: RequestInit = {}
): Promise<Response> {
  return safeFetchWithRedirects(
    rawUrl,
    { ...init, signal: init.signal ?? AbortSignal.timeout(12_000) },
    {
      allowedSuffixes: QQ_AUTH_ALLOWED_DOMAINS,
      requireHttps: true,
      maxRedirects: 3,
    }
  );
}

const BIND_CREDENTIAL_QUERY_KEYS = ["cookie", "qrsig", "qrcode_key"] as const;

async function handlePlatformBind(
  req: Request,
  apiPath: string,
  params: Record<string, any>,
  rateHeaders: Record<string, string>
): Promise<Response> {
  const noStoreHeaders = {
    ...rateHeaders,
    "Cache-Control": "no-store",
  };
  const reqUrl = new URL(req.url);
  for (const key of BIND_CREDENTIAL_QUERY_KEYS) {
    if (reqUrl.searchParams.has(key)) {
      return Response.json(
        { code: 400, message: "敏感绑定凭据必须通过 POST 请求体提交，禁止放在 URL 查询参数中" },
        { status: 400, headers: noStoreHeaders }
      );
    }
  }
  try {
    if (apiPath === "/bind/bilibili/qr/generate") {
      const resp = await fetchBilibiliAuthSafe(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/" } }
      );
      const json: any = await readBoundedJsonResponse(resp);
      const qrKey = json?.data?.qrcode_key || "";
      const qrUrl = json?.data?.url || "";
      if (!qrKey || !qrUrl) {
        return Response.json(
          { code: 502, message: "获取 B 站登录二维码失败" },
          { status: 502, headers: noStoreHeaders }
        );
      }
      const qrImg = await renderQrPngDataUrl(qrUrl);
      return Response.json(
        { code: 200, data: { qrcode_key: qrKey, url: qrUrl, qrImg } },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/bilibili/qr/poll") {
      const qrKey = String(params.qrcode_key || "").trim();
      if (!qrKey) {
        return Response.json(
          { code: 400, status: "error", message: "缺少 qrcode_key" },
          { status: 400, headers: noStoreHeaders }
        );
      }
      const resp = await fetchBilibiliAuthSafe(
        `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrKey)}`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/" } }
      );
      const setCookies = getSetCookieHeaders(resp.headers);
      const json: any = await readBoundedJsonResponse(resp);
      const inner = json?.data || json || {};
      const pollCode = Number(inner.code);
      if (pollCode === 86101) {
        return Response.json(
          { code: 200, status: "waiting", message: "等待使用哔哩哔哩 App 扫码" },
          { status: 200, headers: noStoreHeaders }
        );
      }
      if (pollCode === 86090) {
        return Response.json(
          { code: 200, status: "scanned", message: "已扫码，请在手机 B 站确认登录" },
          { status: 200, headers: noStoreHeaders }
        );
      }
      if (pollCode === 86038) {
        return Response.json(
          { code: 200, status: "expired", message: "二维码已过期，请点击刷新" },
          { status: 200, headers: noStoreHeaders }
        );
      }
      if (pollCode === 0) {
        const jar = parseRawCookiesIntoJar(setCookies);
        if (typeof inner.url === "string" && inner.url) {
          try {
            const u = new URL(inner.url);
            for (const k of BILIBILI_WHITELIST_KEYS) {
              const v = u.searchParams.get(k);
              if (v && !jar[k]) jar[k] = v;
            }
          } catch {
            // ignore
          }
        }
        const filtered = filterJarByKeys(jar, BILIBILI_WHITELIST_KEYS);
        if (!filtered.SESSDATA) {
          return Response.json(
            { code: 200, status: "error", message: "未获取到 B 站登录凭据，请刷新重试" },
            { status: 200, headers: noStoreHeaders }
          );
        }
        const cookieStr = formatJarCookie(filtered);
        const navResp = await fetchBilibiliAuthSafe("https://api.bilibili.com/x/web-interface/nav", {
          headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/", Cookie: cookieStr },
        });
        const navJson: any = await readBoundedJsonResponse(navResp);
        const d = navJson?.data || {};
        const profile = {
          isLogin: Boolean(d.isLogin),
          uid: String(d.mid || filtered.DedeUserID || ""),
          nickname: String(d.uname || (filtered.DedeUserID ? `B站用户 ${filtered.DedeUserID}` : "哔哩哔哩用户")),
          avatar: upgradeExternalHttps(d.face),
          isVip: Number(d.vipStatus) === 1,
        };
        return Response.json(
          { code: 200, status: "confirmed", message: "B 站绑定成功", profile, cookie: cookieStr },
          { status: 200, headers: noStoreHeaders }
        );
      }
      return Response.json(
        { code: 200, status: "error", message: String(inner.message || "获取 B 站扫码状态失败") },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/bilibili/nav") {
      const cookie = sanitizeBilibiliCookie(params.cookie);
      if (!cookie) {
        return Response.json({ code: 401, message: "B 站尚未绑定" }, { status: 401, headers: noStoreHeaders });
      }
      const navResp = await fetchBilibiliAuthSafe("https://api.bilibili.com/x/web-interface/nav", {
        headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/", Cookie: cookie },
      });
      const navJson: any = await readBoundedJsonResponse(navResp);
      const d = navJson?.data || {};
      if (!d.isLogin) {
        return Response.json(
          { code: 401, message: "B 站登录状态已过期，请重新扫码绑定" },
          { status: 401, headers: noStoreHeaders }
        );
      }
      return Response.json(
        {
          code: 200,
          profile: {
            isLogin: true,
            uid: String(d.mid || ""),
            nickname: String(d.uname || "哔哩哔哩用户"),
            avatar: upgradeExternalHttps(d.face),
            isVip: Number(d.vipStatus) === 1,
          },
        },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/bilibili/fav/folders") {
      const cookie = sanitizeBilibiliCookie(params.cookie);
      const uid = String(params.uid || "").trim();
      if (!uid) {
        return Response.json(
          { code: 400, folders: [], message: "缺少 B 站用户 UID" },
          { status: 400, headers: noStoreHeaders }
        );
      }
      const resp = await fetchBilibiliAuthSafe(
        `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(uid)}&type=2`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/", ...(cookie ? { Cookie: cookie } : {}) } }
      );
      const json: any = await readBoundedJsonResponse(resp);
      const rawList = Array.isArray(json?.data?.list) ? json.data.list : [];
      const folders = rawList.map((o: any) => ({
        id: Number(o?.id || 0),
        title: String(o?.title || "默认收藏夹"),
        mediaCount: Number(o?.media_count || 0),
      }));
      return Response.json({ code: 200, folders }, { status: 200, headers: noStoreHeaders });
    }

    if (apiPath === "/bind/bilibili/fav/resources") {
      const mediaId = String(params.mediaId || "").trim();
      const pn = Math.max(1, Number(params.pn || 1) || 1);
      const ps = Math.min(20, Math.max(1, Number(params.ps || 20) || 20));
      const cookie = sanitizeBilibiliCookie(params.cookie);
      if (!mediaId) {
        return Response.json(
          { code: 400, items: [], message: "缺少收藏夹 ID" },
          { status: 400, headers: noStoreHeaders }
        );
      }
      const resp = await fetchBilibiliAuthSafe(
        `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(mediaId)}&pn=${pn}&ps=${ps}&platform=web`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://www.bilibili.com/", ...(cookie ? { Cookie: cookie } : {}) } }
      );
      const json: any = await readBoundedJsonResponse(resp);
      const medias = Array.isArray(json?.data?.medias) ? json.data.medias : [];
      const items = medias
        .filter((o: any) => Boolean(o?.bvid))
        .map((o: any) => ({
          id: Number(o.id || 0),
          bvid: String(o.bvid),
          cid: Number(o?.ugc?.first_cid || 0),
          title: String(o.title || o.bvid),
          cover: upgradeExternalHttps(o.cover),
          durationSec: Number(o.duration || 0),
          authorName: String(o?.upper?.name || "UP主"),
        }));
      return Response.json(
        { code: 200, hasMore: Boolean(json?.data?.has_more), items },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/bilibili/audio/resolve") {
      const bvid = String(params.bvid || "").trim();
      let cid = Number(params.cid || 0) || 0;
      const cookie = sanitizeBilibiliCookie(params.cookie);
      if (!bvid) {
        return Response.json({ code: 400, message: "缺少 bvid" }, { status: 400, headers: noStoreHeaders });
      }
      const reqHeaders: Record<string, string> = {
        "User-Agent": BIND_BROWSER_UA,
        Referer: "https://www.bilibili.com/",
      };
      if (cookie) reqHeaders.Cookie = cookie;
      if (cid <= 0) {
        const viewResp = await fetchBilibiliAuthSafe(
          `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
          { headers: reqHeaders }
        );
        const viewJson: any = await readBoundedJsonResponse(viewResp);
        cid = Number(viewJson?.data?.cid || viewJson?.data?.pages?.[0]?.cid || 0);
      }
      if (cid <= 0) {
        return Response.json({ code: 404, message: "未找到 B 站分 P 信息" }, { status: 200, headers: noStoreHeaders });
      }
      const playResp = await fetchBilibiliAuthSafe(
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=80&fnval=16&fourk=1`,
        { headers: reqHeaders }
      );
      const playJson: any = await readBoundedJsonResponse(playResp);
      const dashAudio = Array.isArray(playJson?.data?.dash?.audio) ? playJson.data.dash.audio : [];
      let bestUrl = "";
      let bestBw = 0;
      for (const a of dashAudio) {
        const bw = Number(a?.bandwidth || 0);
        const base = String(a?.baseUrl || a?.base_url || "");
        if (base && bw >= bestBw) {
          bestBw = bw;
          bestUrl = base;
        }
      }
      if (!bestUrl) {
        bestUrl = String(playJson?.data?.durl?.[0]?.url || "");
      }
      const safeUrl = upgradeExternalHttps(bestUrl);
      if (!safeUrl) {
        return Response.json(
          { code: 404, message: "未能提取该 B 站音频播放地址" },
          { status: 200, headers: noStoreHeaders }
        );
      }
      return Response.json(
        { code: 200, data: { url: safeUrl, br: bestBw || 192000, bvid, cid } },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/qq/qr/generate") {
      const resp = await fetchQqAuthSafe(
        `https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=100497308`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://xui.ptlogin2.qq.com/" } }
      );
      const setCookies = getSetCookieHeaders(resp.headers);
      const jar = parseRawCookiesIntoJar(setCookies);
      const qrsig = jar.qrsig || "";
      const buf = await readBoundedBinaryResponse(resp, MAX_BIND_QR_IMAGE_BYTES);
      if (!qrsig || buf.length === 0) {
        return Response.json(
          { code: 502, message: "获取 QQ 二维码失败，建议使用手动粘贴 Cookie" },
          { status: 502, headers: noStoreHeaders }
        );
      }
      return Response.json(
        { code: 200, data: { qrsig, qrImg: `data:image/png;base64,${buf.toString("base64")}` } },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/qq/qr/poll") {
      const qrsig = String(params.qrsig || "").trim();
      if (!qrsig || /[;\s\u0000-\u001f\u007f]/.test(qrsig)) {
        return Response.json(
          { code: 400, status: "error", message: "缺少或非法的 qrsig" },
          { status: 400, headers: noStoreHeaders }
        );
      }
      const ptqrtoken = computeBindQqPtqrToken(qrsig);
      const u1 = encodeURIComponent("https://y.qq.com/n/ryqq/profile");
      const pollResp = await fetchQqAuthSafe(
        `https://ssl.ptlogin2.qq.com/ptqrlogin?u1=${u1}&ptqrtoken=${ptqrtoken}&ptredirect=1&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-${Date.now()}&js_ver=23090814&js_type=1&login_sig=&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308&`,
        {
          headers: {
            "User-Agent": BIND_BROWSER_UA,
            Referer: "https://xui.ptlogin2.qq.com/",
            Cookie: `qrsig=${qrsig}`,
          },
        }
      );
      const collected: string[] = [...getSetCookieHeaders(pollResp.headers)];
      const bodyText = await readBoundedTextResponse(pollResp, MAX_BIND_RESPONSE_BYTES);
      const parsed = parseBindQqPtuiCB(bodyText);
      if (parsed.status !== "confirmed") {
        return Response.json(
          { code: 200, status: parsed.status, ptCode: parsed.code, message: parsed.message },
          { status: 200, headers: noStoreHeaders }
        );
      }
      if (parsed.redirectUrl) {
        const curJar = filterJarByKeys(parseRawCookiesIntoJar(collected), QQ_COOKIE_WHITELIST);
        let sendInitialCookie = false;
        try {
          sendInitialCookie = new URL(parsed.redirectUrl).hostname.toLowerCase() === "ssl.ptlogin2.qq.com";
        } catch {
          sendInitialCookie = false;
        }
        await safeFetchWithRedirects(
          parsed.redirectUrl,
          {
            method: "GET",
            signal: AbortSignal.timeout(12_000),
            headers: {
              "User-Agent": BIND_BROWSER_UA,
              Referer: "https://y.qq.com/",
              ...(sendInitialCookie && Object.keys(curJar).length > 0 ? { Cookie: formatJarCookie(curJar) } : {}),
            },
          },
          {
            allowedSuffixes: QQ_AUTH_ALLOWED_DOMAINS,
            requireHttps: true,
            maxRedirects: 5,
            onResponse: (hopResp) => {
              collected.push(...getSetCookieHeaders(hopResp.headers));
            },
          }
        );
      }
      const finalJar = filterJarByKeys(parseRawCookiesIntoJar(collected), QQ_COOKIE_WHITELIST);
      const uid = normalizeBindQqUin(finalJar.uin || finalJar.p_uin);
      const hasAuth = Array.from(QQ_AUTH_KEYS).some((k) => Boolean(finalJar[k]));
      if (!uid || !hasAuth) {
        return Response.json(
          {
            code: 200,
            status: "risk_control",
            message: "QQ 授权回调受风控限制未能自动提取音乐凭据，请展开下方「手动粘贴 QQ 音乐 Cookie」完成绑定",
          },
          { status: 200, headers: noStoreHeaders }
        );
      }
      const cookieStr = formatJarCookie(finalJar);
      return Response.json(
        {
          code: 200,
          status: "confirmed",
          message: "QQ 音乐绑定成功",
          profile: {
            uid,
            nickname: parsed.nickname || `QQ 音乐用户 ${uid}`,
            avatar: `https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=140`,
          },
          cookie: cookieStr,
        },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/qq/profile") {
      const jar = filterJarByKeys(parseRawCookiesIntoJar([], String(params.cookie || "")), QQ_COOKIE_WHITELIST);
      const uid = normalizeBindQqUin(jar.uin || jar.p_uin);
      const hasAuth = Array.from(QQ_AUTH_KEYS).some((k) => Boolean(jar[k]));
      if (!uid || !hasAuth) {
        return Response.json(
          { code: 400, message: "Cookie 缺少 uin 或 qm_keyst / qqmusic_key / p_skey 等鉴权字段" },
          { status: 400, headers: noStoreHeaders }
        );
      }
      const normalizedCookie = formatJarCookie(jar);
      let nickname = `QQ 音乐用户 ${uid}`;
      let avatar = `https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=140`;
      try {
        const resp = await fetchQqAuthSafe(
          `https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&ct=20&userid=${encodeURIComponent(uid)}&reqfrom=1&format=json&inCharset=utf8&outCharset=utf-8`,
          { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://y.qq.com/", Cookie: normalizedCookie } }
        );
        const json: any = await readBoundedJsonResponse(resp);
        if (json?.code === 1000 || json?.code === 400001) {
          return Response.json(
            { code: 401, message: "QQ 音乐 Cookie 已失效，请更新 Cookie 或重新扫码" },
            { status: 401, headers: noStoreHeaders }
          );
        }
        const nick = String(json?.data?.creator?.nick || "").trim();
        const head = upgradeExternalHttps(json?.data?.creator?.headpic);
        if (nick) nickname = nick;
        if (head) avatar = head;
      } catch {
        // fallback gracefully to UIN profile
      }
      return Response.json(
        { code: 200, profile: { uid, nickname, avatar }, cookie: normalizedCookie },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/qq/playlists") {
      const jar = filterJarByKeys(parseRawCookiesIntoJar([], String(params.cookie || "")), QQ_COOKIE_WHITELIST);
      const uid = String(params.uid || "").trim() || normalizeBindQqUin(jar.uin || jar.p_uin);
      const normalizedCookie = formatJarCookie(jar);
      if (!uid || !normalizedCookie) {
        return Response.json(
          { code: 401, playlists: [], message: "QQ 音乐尚未绑定" },
          { status: 401, headers: noStoreHeaders }
        );
      }
      const resp = await fetchQqAuthSafe(
        `https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=${encodeURIComponent(uid)}&sin=0&size=50&r=${Date.now()}&g_tk=5381&loginUin=${encodeURIComponent(uid)}&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://y.qq.com/", Cookie: normalizedCookie } }
      );
      const json: any = await readBoundedJsonResponse(resp);
      const rawList = Array.isArray(json?.data?.disslist) ? json.data.disslist : [];
      const playlists = rawList
        .filter((o: any) => Number(o?.tid) > 0 && o?.diss_name)
        .map((o: any) => ({
          tid: String(o.tid),
          name: String(o.diss_name),
          cover: upgradeExternalHttps(o.diss_cover),
          songCount: Number(o.song_cnt || 0),
        }));
      return Response.json({ code: 200, playlists }, { status: 200, headers: noStoreHeaders });
    }

    if (apiPath === "/bind/qq/playlist/detail") {
      const tid = String(params.tid || "").trim();
      const jar = filterJarByKeys(parseRawCookiesIntoJar([], String(params.cookie || "")), QQ_COOKIE_WHITELIST);
      const uid = normalizeBindQqUin(jar.uin || jar.p_uin) || "0";
      const normalizedCookie = formatJarCookie(jar);
      if (!tid) {
        return Response.json({ code: 400, message: "缺少歌单 ID" }, { status: 400, headers: noStoreHeaders });
      }
      const resp = await fetchQqAuthSafe(
        `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(tid)}&g_tk=5381&loginUin=${encodeURIComponent(uid)}&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
        { headers: { "User-Agent": BIND_BROWSER_UA, Referer: "https://y.qq.com/", Cookie: normalizedCookie } }
      );
      const json: any = await readBoundedJsonResponse(resp);
      const cd = Array.isArray(json?.cdlist) ? json.cdlist[0] : null;
      if (!cd) {
        return Response.json({ code: 404, message: "未找到 QQ 音乐歌单详情" }, { status: 200, headers: noStoreHeaders });
      }
      const tracks = (Array.isArray(cd.songlist) ? cd.songlist : []).map((s: any) => {
        const albumMid = String(s?.album?.mid || "");
        return {
          id: Number(s?.id || 0),
          mid: String(s?.mid || ""),
          name: String(s?.name || "未知歌曲"),
          artists: Array.isArray(s?.singer) ? s.singer.map((a: any) => ({ id: a?.id || 0, name: a?.name || "" })) : [],
          albumName: String(s?.album?.name || ""),
          albumMid,
          durationMs: Number(s?.interval || 0) * 1000,
          picUrl: albumMid ? `https://y.qq.com/music/photo_new/T002R300x300M000${albumMid}.jpg` : "",
        };
      });
      return Response.json(
        {
          code: 200,
          playlist: {
            tid,
            name: String(cd.dissname || "QQ 音乐歌单"),
            cover: upgradeExternalHttps(cd.logo),
            tracks,
          },
        },
        { status: 200, headers: noStoreHeaders }
      );
    }

    if (apiPath === "/bind/qq/unblock") {
      const songName = String(params.name || "").trim();
      const artist = String(params.artist || "").trim();
      const jar = filterJarByKeys(parseRawCookiesIntoJar([], String(params.cookie || "")), QQ_COOKIE_WHITELIST);
      const uid = normalizeBindQqUin(jar.uin || jar.p_uin);
      const normalizedCookie = formatJarCookie(jar);
      if (!songName || !uid || !normalizedCookie) {
        return Response.json({ code: 404, message: "缺少歌曲名或 QQ 音乐凭据" }, { status: 200, headers: noStoreHeaders });
      }
      const searchResp = await fetchQqAuthSafe("https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: {
          "User-Agent": BIND_BROWSER_UA,
          Referer: "https://y.qq.com/",
          Origin: "https://y.qq.com",
          "Content-Type": "application/json",
          Cookie: normalizedCookie,
        },
        body: JSON.stringify({
          comm: { uin: Number(uid) || 0, format: "json", ct: 24, cv: 0 },
          req_0: {
            module: "music.search.SearchCgiService",
            method: "DoSearchForQQMusicDesktop",
            param: { query: `${songName} ${artist}`.trim(), page_num: 1, num_per_page: 5, search_type: 0 },
          },
        }),
      });
      const searchJson: any = await readBoundedJsonResponse(searchResp);
      const firstMid = searchJson?.req_0?.data?.body?.song?.list?.[0]?.mid;
      if (!firstMid) {
        return Response.json({ code: 404, message: "QQ 音乐未匹配到可用曲目" }, { status: 200, headers: noStoreHeaders });
      }
      const vkeyResp = await fetchQqAuthSafe("https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: {
          "User-Agent": BIND_BROWSER_UA,
          Referer: "https://y.qq.com/",
          Origin: "https://y.qq.com",
          "Content-Type": "application/json",
          Cookie: normalizedCookie,
        },
        body: JSON.stringify({
          comm: { uin: Number(uid) || 0, format: "json", ct: 24, cv: 0 },
          req_vkey: {
            module: "music.vkey.GetVkey",
            method: "CgiGetVkey",
            param: {
              guid: "8912432100",
              songmid: [firstMid],
              songtype: [0],
              uin: uid,
              loginflag: 1,
              platform: "20",
            },
          },
        }),
      });
      const vkeyJson: any = await readBoundedJsonResponse(vkeyResp);
      const vkeyData = vkeyJson?.req_vkey?.data;
      const purl = String(vkeyData?.midurlinfo?.[0]?.purl || "");
      if (!purl) {
        return Response.json({ code: 404, message: "未能提取该曲目 QQ 音乐链接" }, { status: 200, headers: noStoreHeaders });
      }
      const sip = upgradeExternalHttps(vkeyData?.sip?.[0] || "https://ws.stream.qqmusic.qq.com/").replace(/\/+$/, "");
      return Response.json(
        {
          code: 200,
          message: "success",
          data: { url: upgradeExternalHttps(`${sip}/${purl}`), br: 320000, size: 0, platform: "qq-bound", gain: 0 },
        },
        { status: 200, headers: noStoreHeaders }
      );
    }

    return Response.json({ code: 404, message: "Unknown bind endpoint" }, { status: 404, headers: noStoreHeaders });
  } catch (err: any) {
    const msg = String(err?.message || "Platform auth proxy error");
    const status = msg.startsWith("SSRF blocked") ? 403 : 502;
    return Response.json({ code: status, message: status === 403 ? msg : "平台认证服务暂时不可用" }, { status, headers: noStoreHeaders });
  }
}

const EXTERNAL_FALLBACK_TEXT_MSG =
  "该链接暂无法自动读取，可复制歌单文字使用「文本导入」";
const MAX_EXTERNAL_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_EXTERNAL_IMPORT_TRACKS = 300;

export function sanitizeExternalPlainText(raw: unknown, maxLen: number = 160): string {
  if (raw === null || raw === undefined) return "";
  let s = String(raw);
  if (!s.trim()) return "";
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<[^>]*>/g, " ");
  s = normalizeTrackText(s);
  s = s
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d{1,6});/g, (_, n) => {
      const code = Number(n);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
  s = s.replace(/<[^>]*>/g, " ");
  s = s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (maxLen > 0 && s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

function sanitizePlainDisplayText(raw: unknown, maxLen: number = 160): string {
  if (raw === null || raw === undefined) return "";
  let s = String(raw);
  if (!s.trim()) return "";
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<[^>]*>/g, " ");
  s = s
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d{1,6});/g, (_, n) => {
      const code = Number(n);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hx) => {
      const code = parseInt(hx, 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
  s = s.replace(/<[^>]*>/g, " ");
  s = s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (maxLen > 0 && s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

function detectExternalPlatformFromHost(host: string): string {
  const h = host.toLowerCase();
  if (h.includes("douyin.com")) return "qishui";
  if (h.endsWith("y.qq.com")) return "qq";
  if (h.endsWith("kugou.com")) return "kugou";
  if (h.endsWith("kuwo.cn")) return "kuwo";
  if (h === "163cn.tv" || h.endsWith("music.163.com")) return "netease";
  return "unknown";
}

async function readBoundedTextResponse(resp: Response, maxBytes: number = MAX_EXTERNAL_IMPORT_BYTES): Promise<string> {
  if (!resp.body) {
    const t = await resp.text();
    return t.slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      if (remain <= 0) break;
      if (value.byteLength > remain) {
        chunks.push(value.subarray(0, remain));
        total += remain;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function parseJsonObjectLenient(raw: string): any {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

interface ParsedExternalTrack {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  neteaseId?: number;
}

function dedupeExternalTracks(tracks: ParsedExternalTrack[]): ParsedExternalTrack[] {
  const seen = new Set<string>();
  const out: ParsedExternalTrack[] = [];
  for (const t of tracks) {
    const title = sanitizePlainDisplayText(t.title, 120);
    const artist = sanitizePlainDisplayText(t.artist, 80);
    if (!title) continue;
    const key = `${title.toLowerCase()}::${artist.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title,
      artist,
      ...(t.album ? { album: sanitizePlainDisplayText(t.album, 100) } : {}),
      ...(t.durationMs && t.durationMs > 0 ? { durationMs: t.durationMs } : {}),
      ...(t.neteaseId && t.neteaseId > 0 ? { neteaseId: t.neteaseId } : {}),
    });
    if (out.length >= MAX_EXTERNAL_IMPORT_TRACKS) break;
  }
  return out;
}

function extractTitleFromHtml(html: string): string {
  const ogMatch =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']{1,160})["']/i.exec(html) ||
    /<meta[^>]+content=["']([^"']{1,160})["'][^>]+property=["']og:title["']/i.exec(html) ||
    /<title[^>]*>([^<]{1,160})<\/title>/i.exec(html);
  if (!ogMatch?.[1]) return "";
  return sanitizePlainDisplayText(
    ogMatch[1]
      .replace(/[-_|\s]*(?:QQ音乐|酷狗音乐|酷我音乐|网易云音乐|汽水音乐).*$/i, "")
      .trim(),
    80
  );
}

function extractTracksFromEmbeddedJson(html: string): { playlistName: string; tracks: ParsedExternalTrack[] } {
  const tracks: ParsedExternalTrack[] = [];
  let playlistName = extractTitleFromHtml(html);

  // 模式1：酷狗 / 常见移动端网页 dataFromSmarty / special_name / songlist JSON
  const filenameRe = /"filename"\s*:\s*"([^"]{2,160})"/g;
  let m: RegExpExecArray | null;
  while ((m = filenameRe.exec(html)) !== null && tracks.length < MAX_EXTERNAL_IMPORT_TRACKS) {
    const raw = sanitizePlainDisplayText(m[1], 140);
    const dashIdx = raw.indexOf(" - ");
    if (dashIdx > 0) {
      tracks.push({
        artist: raw.slice(0, dashIdx).trim(),
        title: raw.slice(dashIdx + 3).trim(),
      });
    } else if (raw) {
      tracks.push({ title: raw, artist: "" });
    }
  }

  // 模式2：汽水 / QQ / 通用 {"name"/"songname"/"title": ..., "artists"/"singer": ...}
  const jsonAssignRe = /(?:window\.__INITIAL_STATE__|window\._ROUTER_DATA|window\.__DATA__|dataFromSmarty)\s*=\s*(\{[\s\S]{20,250000}\})\s*[;<]/g;
  let jm: RegExpExecArray | null;
  while ((jm = jsonAssignRe.exec(html)) !== null) {
    try {
      const obj = JSON.parse(jm[1]);
      const stack: any[] = [obj];
      let visited = 0;
      while (stack.length > 0 && visited < 4000) {
        visited++;
        const node = stack.pop();
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node)) {
          for (let idx = node.length - 1; idx >= 0; idx--) {
            const el = node[idx];
            if (el && typeof el === "object") stack.push(el);
          }
          continue;
        }
        const candTitle =
          node.songname ||
          node.songName ||
          node.track_name ||
          (typeof node.name === "string" && (node.singer || node.artists || node.artist || node.author) ? node.name : "") ||
          (typeof node.title === "string" && (node.singer || node.artists || node.artist || node.author) ? node.title : "");
        if (candTitle && typeof candTitle === "string") {
          let artist = "";
          const artistSource = node.singer || node.artists || node.artist_list || node.artist || node.author;
          if (Array.isArray(artistSource)) {
            artist = artistSource
              .map((a: any) => (typeof a === "string" ? a : a?.name || a?.singer_name || ""))
              .filter(Boolean)
              .join(" / ");
          } else if (typeof artistSource === "string") {
            artist = artistSource;
          } else if (artistSource && typeof artistSource === "object") {
            artist = artistSource.name || artistSource.singer_name || "";
          }
          tracks.push({ title: candTitle, artist });
        }
        if (!playlistName && typeof (node.dissname || node.specialname || node.playlist_name) === "string") {
          playlistName = sanitizePlainDisplayText(
            node.dissname || node.specialname || node.playlist_name,
            80
          );
        }
        const vals = Object.values(node);
        for (let idx = vals.length - 1; idx >= 0; idx--) {
          const val = vals[idx];
          if (val && typeof val === "object") stack.push(val);
        }
      }
    } catch {
      // ignore non-JSON script assignment
    }
  }

  return { playlistName, tracks: dedupeExternalTracks(tracks) };
}

async function handleExternalPlaylistImport(
  params: Record<string, any>,
  rateHeaders: Record<string, string>
): Promise<Response> {
  const noStoreHeaders = { ...rateHeaders, "Cache-Control": "no-store" };
  const rawInput = String(params.url || "").trim();
  if (!rawInput) {
    return Response.json(
      { code: 400, ok: false, message: "请输入外部歌单分享链接" },
      { status: 400, headers: noStoreHeaders }
    );
  }

  const extractedMatch = /https?:\/\/[^\s"'<>]+/i.exec(rawInput);
  const candidateUrl = (extractedMatch ? extractedMatch[0] : rawInput).replace(
    /[】》）」』”’，。！？、；：.,!?;:'")\]]+$/u,
    ""
  );

  let validatedUrl: URL;
  try {
    validatedUrl = await validateOutboundUrl(candidateUrl, {
      allowedSuffixes: EXTERNAL_PLAYLIST_ALLOWED_DOMAINS,
    });
  } catch (err: any) {
    const msg = String(err?.message || "SSRF blocked");
    return Response.json(
      {
        code: 403,
        ok: false,
        blocked: true,
        message: "暂不支持该链接域名，请使用汽水 / QQ / 酷狗 / 酷我 / 网易云分享链接或切换至「文本导入」",
        detail: msg.startsWith("SSRF blocked") ? msg : undefined,
      },
      { status: 403, headers: noStoreHeaders }
    );
  }

  let platform = detectExternalPlatformFromHost(validatedUrl.hostname);

  try {
    const fetchOpts: SafeFetchOptions = {
      allowedSuffixes: EXTERNAL_PLAYLIST_ALLOWED_DOMAINS,
      maxRedirects: 4,
    };
    const commonHeaders = {
      "User-Agent": BIND_BROWSER_UA,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };

    const initialResp = await safeFetchWithRedirects(
      validatedUrl.toString(),
      { method: "GET", headers: commonHeaders, signal: AbortSignal.timeout(10_000) },
      fetchOpts
    );
    const finalUrlStr = initialResp.url || validatedUrl.toString();
    const finalUrl = new URL(finalUrlStr);
    platform = detectExternalPlatformFromHost(finalUrl.hostname);

    let playlistName = "";
    let tracks: ParsedExternalTrack[] = [];

    if (platform === "netease") {
      const html = await readBoundedTextResponse(initialResp);
      const idMatch =
        /[?&]id=(\d{4,16})/i.exec(finalUrlStr) ||
        /\/playlist\/(\d{4,16})/i.exec(finalUrlStr) ||
        /\/playlist\?[^"'\s]*id=(\d{4,16})/i.exec(html);
      const playlistId = idMatch?.[1] || "";
      if (playlistId && typeof ncmApi.playlist_detail === "function") {
        const anon = await ensureAnonymousCookie();
        const detailRes = await ncmApi.playlist_detail({
          id: playlistId,
          cookie: anon,
          realIP: DEFAULT_CN_IP,
        });
        const pl = detailRes?.body?.playlist;
        if (pl) {
          playlistName = sanitizePlainDisplayText(pl.name, 80);
          const plTracks: any[] = Array.isArray(pl.tracks) ? pl.tracks : [];
          for (const t of plTracks.slice(0, MAX_EXTERNAL_IMPORT_TRACKS)) {
            const artist = Array.isArray(t?.ar)
              ? t.ar.map((a: any) => a?.name).filter(Boolean).join(" / ")
              : "";
            tracks.push({
              title: String(t?.name || ""),
              artist,
              album: String(t?.al?.name || ""),
              durationMs: Number(t?.dt) || 0,
              neteaseId: Number(t?.id) || 0,
            });
          }
          const trackIds: number[] = Array.isArray(pl.trackIds)
            ? pl.trackIds
                .map((x: any) => Number(x?.id))
                .filter((id: number) => Number.isFinite(id) && id > 0)
            : [];
          if (
            trackIds.length > tracks.length &&
            trackIds.length <= MAX_EXTERNAL_IMPORT_TRACKS &&
            typeof ncmApi.song_detail === "function"
          ) {
            const existingIds = new Set(tracks.map((t) => t.neteaseId).filter(Boolean));
            const missingIds = trackIds.filter((id) => !existingIds.has(id)).slice(0, MAX_EXTERNAL_IMPORT_TRACKS - tracks.length);
            if (missingIds.length > 0) {
              const songRes = await ncmApi.song_detail({
                ids: missingIds.join(","),
                cookie: anon,
                realIP: DEFAULT_CN_IP,
              });
              const extraSongs: any[] = Array.isArray(songRes?.body?.songs) ? songRes.body.songs : [];
              for (const s of extraSongs) {
                const artist = Array.isArray(s?.ar)
                  ? s.ar.map((a: any) => a?.name).filter(Boolean).join(" / ")
                  : "";
                tracks.push({
                  title: String(s?.name || ""),
                  artist,
                  album: String(s?.al?.name || ""),
                  durationMs: Number(s?.dt) || 0,
                  neteaseId: Number(s?.id) || 0,
                });
              }
            }
          }
        }
      }
      if (!playlistName) playlistName = extractTitleFromHtml(html);
    } else if (platform === "qq") {
      const html = await readBoundedTextResponse(initialResp);
      const idMatch =
        /[?&](?:id|disstid)=(\d{4,16})/i.exec(finalUrlStr) ||
        /\/playlist\/(\d{4,16})/i.exec(finalUrlStr) ||
        /"disstid"\s*:\s*"?(\d{4,16})"?/i.exec(html);
      const disstid = idMatch?.[1] || "";
      if (disstid) {
        try {
          const apiResp = await safeFetchWithRedirects(
            `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(
              disstid
            )}&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
            {
              headers: {
                ...commonHeaders,
                Referer: "https://y.qq.com/",
              },
              signal: AbortSignal.timeout(8000),
            },
            fetchOpts
          );
          const apiText = await readBoundedTextResponse(apiResp);
          const json = parseJsonObjectLenient(apiText);
          const cd = Array.isArray(json?.cdlist) ? json.cdlist[0] : null;
          if (cd) {
            playlistName = sanitizePlainDisplayText(cd.dissname, 80);
            const list: any[] = Array.isArray(cd.songlist) ? cd.songlist : [];
            for (const s of list.slice(0, MAX_EXTERNAL_IMPORT_TRACKS)) {
              const artist = Array.isArray(s?.singer)
                ? s.singer.map((a: any) => a?.name).filter(Boolean).join(" / ")
                : "";
              tracks.push({
                title: String(s?.name || s?.songname || ""),
                artist,
                album: String(s?.album?.name || s?.albumname || ""),
                durationMs: Number(s?.interval || 0) * 1000,
              });
            }
          }
        } catch {
          // fallback below
        }
      }
      if (tracks.length === 0) {
        const embedded = extractTracksFromEmbeddedJson(html);
        if (!playlistName) playlistName = embedded.playlistName;
        tracks = embedded.tracks;
      }
    } else if (platform === "kuwo") {
      const html = await readBoundedTextResponse(initialResp);
      const pidMatch =
        /playlist_detail\/(\d{4,16})/i.exec(finalUrlStr) ||
        /[?&](?:pid|id)=(\d{4,16})/i.exec(finalUrlStr) ||
        /"id"\s*:\s*"?(\d{4,16})"?/i.exec(html);
      const pid = pidMatch?.[1] || "";
      if (pid) {
        try {
          const apiResp = await safeFetchWithRedirects(
            `https://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${encodeURIComponent(
              pid
            )}&pn=0&rn=300&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.1.1.2_BCS2`,
            { headers: { ...commonHeaders, Referer: "https://kuwo.cn/" }, signal: AbortSignal.timeout(8000) },
            fetchOpts
          );
          const json: any = await apiResp.json().catch(() => ({}));
          playlistName = sanitizePlainDisplayText(json?.title, 80);
          const musicList: any[] = Array.isArray(json?.musiclist) ? json.musiclist : [];
          for (const m of musicList.slice(0, MAX_EXTERNAL_IMPORT_TRACKS)) {
            tracks.push({
              title: String(m?.name || ""),
              artist: String(m?.artist || ""),
              album: String(m?.album || ""),
              durationMs: Number(m?.duration || 0) * 1000,
            });
          }
        } catch {
          // fallback to html
        }
      }
      if (tracks.length === 0) {
        const embedded = extractTracksFromEmbeddedJson(html);
        if (!playlistName) playlistName = embedded.playlistName;
        tracks = embedded.tracks;
      }
    } else {
      // kugou / qishui SSR HTML 与 JSON 提取
      const html = await readBoundedTextResponse(initialResp);
      const specialMatch =
        /[?&]specialid=(\d{4,16})/i.exec(finalUrlStr) ||
        /special\/single\/(\d{4,16})/i.exec(finalUrlStr);
      if (platform === "kugou" && specialMatch?.[1]) {
        try {
          const kgResp = await safeFetchWithRedirects(
            `https://m.kugou.com/plist/list/${encodeURIComponent(specialMatch[1])}?json=true`,
            { headers: { ...commonHeaders, Referer: "https://m.kugou.com/" }, signal: AbortSignal.timeout(8000) },
            fetchOpts
          );
          const kgJson: any = await kgResp.json().catch(() => ({}));
          const listInfo = kgJson?.info?.list;
          if (listInfo?.specialname) {
            playlistName = sanitizePlainDisplayText(listInfo.specialname, 80);
          }
          const songItems: any[] = Array.isArray(kgJson?.list?.list?.info) ? kgJson.list.list.info : [];
          for (const item of songItems.slice(0, MAX_EXTERNAL_IMPORT_TRACKS)) {
            const filename = String(item?.filename || "");
            const dashIdx = filename.indexOf(" - ");
            if (dashIdx > 0) {
              tracks.push({
                artist: filename.slice(0, dashIdx).trim(),
                title: filename.slice(dashIdx + 3).trim(),
                durationMs: Number(item?.duration || 0) * 1000,
              });
            } else if (filename) {
              tracks.push({ title: filename, artist: "" });
            }
          }
        } catch {
          // fallback below
        }
      }
      if (tracks.length === 0) {
        const embedded = extractTracksFromEmbeddedJson(html);
        if (!playlistName) playlistName = embedded.playlistName;
        tracks = embedded.tracks;
      }
    }

    const cleanTracks = dedupeExternalTracks(tracks);
    if (cleanTracks.length === 0) {
      return Response.json(
        {
          code: 200,
          ok: false,
          fallbackToText: true,
          platform,
          playlistName: playlistName || "",
          message: EXTERNAL_FALLBACK_TEXT_MSG,
        },
        { status: 200, headers: noStoreHeaders }
      );
    }

    return Response.json(
      {
        code: 200,
        ok: true,
        platform,
        playlistName: playlistName || "导入外部歌单",
        tracks: cleanTracks,
      },
      { status: 200, headers: noStoreHeaders }
    );
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (msg.startsWith("SSRF blocked")) {
      return Response.json(
        {
          code: 403,
          ok: false,
          blocked: true,
          message: "暂不支持重定向到该域名或内网地址，请切换至「文本导入」",
        },
        { status: 403, headers: noStoreHeaders }
      );
    }
    return Response.json(
      {
        code: 200,
        ok: false,
        fallbackToText: true,
        platform,
        message: EXTERNAL_FALLBACK_TEXT_MSG,
      },
      { status: 200, headers: noStoreHeaders }
    );
  }
}

const searchCatalog = createCatalogSearch();

async function searchMiguCatalog(
  keywords: string,
  page: number,
  limit: number
): Promise<CatalogPage> {
  const effectiveLimit = Math.min(limit, 20);
  const searchUrl =
    `https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=${encodeURIComponent(keywords)}&pageNo=${page}&pageSize=${effectiveLimit}&searchSwitch=${encodeURIComponent('{"song":1}')}`;
  const resp = await safeFetchWithRedirects(
    searchUrl,
    {
      headers: {
        "User-Agent": BIND_BROWSER_UA,
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(6500),
    },
    { allowedSuffixes: OUTBOUND_AUDIO_ALLOWED_DOMAINS }
  );
  if (!resp.ok) throw new Error("Invalid catalog response");
  const json: any = await resp.json().catch(() => null);
  const list = json?.songResultData?.result;
  if (!Array.isArray(list)) throw new Error("Invalid catalog response");
  const out: ExternalCatalogSongDto[] = [];
  for (const s of list) {
    const trackId = String(s?.copyrightId || s?.contentId || s?.id || "").trim().slice(0, 160);
    const name = sanitizePlainDisplayText(s?.name || "", 120);
    if (!trackId || !name) continue;
    const singers = Array.isArray(s?.singers) ? s.singers : [];
    const artists = singers
      .map((a: any) => sanitizePlainDisplayText(a?.name || "", 60))
      .filter(Boolean)
      .map((n: string) => ({ id: 0, name: n }));
    const rawImg = s?.imgItems?.[0]?.img || s?.imgItems?.[s?.imgItems?.length - 1]?.img || "";
    const picUrl = rawImg ? upgradeExternalHttps(String(rawImg)) : "";
    const albumName = sanitizePlainDisplayText(s?.albums?.[0]?.name || "", 120);
    out.push({
      provider: "migu",
      trackId,
      picUrl,
      name,
      artists: artists.length > 0 ? artists : [{ id: 0, name: "未知歌手" }],
      album: albumName,
      dt: parseDurationToMs(s?.duration ?? s?.length ?? s?.songTime),
    });
  }
  return { songs: out, full: list.length >= effectiveLimit };
}

async function searchJooxCatalog(
  keywords: string,
  page: number,
  limit: number
): Promise<CatalogPage> {
  const response = await safeFetchWithRedirects(
    `https://music-api.gdstudio.xyz/api.php?types=search&source=joox&name=${encodeURIComponent(keywords)}&count=${limit}&pages=${page}`,
    { headers: GDSTUDIO_REQUEST_HEADERS, signal: AbortSignal.timeout(6500) },
    { allowedSuffixes: OUTBOUND_AUDIO_ALLOWED_DOMAINS }
  );
  if (!response.ok) throw new Error("JOOX search failed");
  const list = await response.json();
  if (!Array.isArray(list)) throw new Error("Invalid catalog response");
  const out: ExternalCatalogSongDto[] = [];
  for (const item of list) {
    const trackId = String(item?.url_id || item?.id || "").trim().slice(0, 160);
    const name = sanitizePlainDisplayText(item?.name || "", 120);
    if (!trackId || !name) continue;
    const rawArtists = Array.isArray(item?.artist)
      ? item.artist
      : item?.artist
        ? [item.artist]
        : [];
    const artists = rawArtists
      .map((a: any) =>
        sanitizePlainDisplayText(typeof a === "string" ? a : a?.name || "", 60)
      )
      .filter(Boolean)
      .map((n: string) => ({ id: 0, name: n }));
    const picId = String(item?.pic_id || "").trim().slice(0, 80);
    const lyricId = String(item?.lyric_id || item?.id || trackId).trim().slice(0, 160);
    const picUrl = jooxCover(picId);
    out.push({
      provider: "joox",
      trackId,
      ...(picId ? { picId } : {}),
      ...(lyricId ? { lyricId } : {}),
      picUrl,
      name,
      artists: artists.length > 0 ? artists : [{ id: 0, name: "未知歌手" }],
      album: sanitizePlainDisplayText(item?.album || "", 120),
      dt: parseDurationToMs(item?.duration ?? item?.dt ?? item?.time),
    });
  }
  return { songs: out, full: list.length >= limit };
}

async function searchQqCatalogWithCookie(
  keywords: string,
  page: number,
  limit: number,
  uid: string,
  normalizedCookie: string
): Promise<CatalogPage> {
  if (!uid || !normalizedCookie) throw new Error("Invalid QQ session");
  const searchResp = await fetchQqAuthSafe("https://u.y.qq.com/cgi-bin/musicu.fcg", {
    method: "POST",
    headers: {
      "User-Agent": BIND_BROWSER_UA,
      Referer: "https://y.qq.com/",
      Origin: "https://y.qq.com",
      "Content-Type": "application/json",
      Cookie: normalizedCookie,
    },
    body: JSON.stringify({
      comm: { uin: Number(uid) || 0, format: "json", ct: 24, cv: 0 },
      req_0: {
        module: "music.search.SearchCgiService",
        method: "DoSearchForQQMusicDesktop",
        param: { query: keywords, page_num: page, num_per_page: limit, search_type: 0 },
      },
    }),
    signal: AbortSignal.timeout(6500),
  });
  if (!searchResp.ok) throw new Error("Invalid catalog response");
  const searchJson: any = await searchResp.json().catch(() => ({}));
  const list = searchJson?.req_0?.data?.body?.song?.list;
  if (!Array.isArray(list)) throw new Error("Invalid catalog response");
  const out: ExternalCatalogSongDto[] = [];
  for (const s of list) {
    const mid = String(s?.mid || "").trim().slice(0, 64);
    const name = sanitizePlainDisplayText(s?.name || "", 120);
    if (!mid || !name) continue;
    const singers = Array.isArray(s?.singer) ? s.singer : [];
    const artists = singers
      .map((a: any) => sanitizePlainDisplayText(a?.name || "", 60))
      .filter(Boolean)
      .map((n: string) => ({ id: 0, name: n }));
    const albumMid = String(s?.album?.mid || "").trim();
    const picUrl = /^[A-Za-z0-9]{6,32}$/.test(albumMid)
      ? upgradeExternalHttps(`https://y.qq.com/music/photo_new/T002R300x300M000${albumMid}.jpg`)
      : "";
    out.push({
      provider: "qq",
      trackId: mid,
      ...(albumMid ? { picId: albumMid } : {}),
      picUrl,
      name,
      artists: artists.length > 0 ? artists : [{ id: 0, name: "未知歌手" }],
      album: sanitizePlainDisplayText(s?.album?.name || "", 120),
      dt: Number(s?.interval || 0) * 1000,
    });
  }
  return { songs: out, full: list.length >= limit };
}

async function handleExternalMusicSearch(
  req: Request,
  params: Record<string, any>,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const keywords = sanitizePlainDisplayText(params.keywords || "", 80);
  if (!keywords) {
    return Response.json(
      { code: 400, msg: "Missing keywords", result: { songs: [], hasMore: false } },
      { status: 400, headers: corsHeaders }
    );
  }
  const page = Math.min(10, Math.max(1, Math.floor(Number(params.page) || 1)));
  const limit = Math.min(50, Math.max(1, Math.floor(Number(params.limit) || 30)));

  const hasPostQqCookie = req.method === "POST" && typeof params.qqCookie === "string" && params.qqCookie.trim().length > 0;
  const respHeaders = hasPostQqCookie
    ? { ...corsHeaders, "Cache-Control": "no-store" }
    : corsHeaders;

  let qqUid = "";
  let qqCookie = "";
  if (hasPostQqCookie) {
    const jar = filterJarByKeys(parseRawCookiesIntoJar([], String(params.qqCookie || "")), QQ_COOKIE_WHITELIST);
    qqUid = normalizeBindQqUin(jar.uin || jar.p_uin);
    qqCookie = qqUid ? formatJarCookie(jar) : "";
  }

  const result = await searchCatalog(keywords, page, limit, parseCatalogPages(params.providerPages),
    qqCookie ? crypto.createHash("sha256").update(qqCookie).digest("hex") : "", {
      ...(hasPostQqCookie ? {
        qq: (next) => searchQqCatalogWithCookie(keywords, next, limit, qqUid, qqCookie),
      } : {}),
      migu: (next) => searchMiguCatalog(keywords, next, limit),
      joox: (next) => searchJooxCatalog(keywords, next, limit),
    });
  return Response.json({ code: 200, result }, { status: 200, headers: respHeaders });
}

async function handleExternalLyric(
  params: Record<string, any>,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const provider = String(params.provider || "joox").trim().toLowerCase();
  const trackId = String(params.id || "").trim().slice(0, 160);
  const name = sanitizePlainDisplayText(params.name || "", 80);
  const artist = sanitizePlainDisplayText(params.artist || "", 80);

  const fetchJooxLyricById = async (idValue: string): Promise<{ lyric: string; tlyric: string } | null> => {
    if (!idValue) return null;
    const json: any = await fetchGdStudioJson(
      `https://music-api.gdstudio.xyz/api.php?types=lyric&source=joox&id=${encodeURIComponent(idValue)}`,
      6000
    );
    const lyric = typeof json?.lyric === "string" ? json.lyric : "";
    const tlyric = typeof json?.tlyric === "string" ? json.tlyric : "";
    if (lyric.trim()) {
      return { lyric, tlyric };
    }
    return null;
  };

  let resolved = provider === "joox" && trackId ? await fetchJooxLyricById(trackId) : null;
  if (!resolved && name) {
    const query = `${name} ${artist}`.trim();
    const { songs: candidates } = await searchJooxCatalog(query, 1, 5).catch(() => ({ songs: [] }));
    if (candidates.length > 0) {
      const ranked = rankCandidates(
        candidates,
        (c) => ({
          title: c.name,
          artists: c.artists.map((a) => a.name).join(" "),
          durationMs: c.dt,
        }),
        { targetTitle: name, targetArtists: artist }
      );
      const top = ranked[0]?.item || candidates[0];
      const topId = top.lyricId || top.trackId;
      if (topId) {
        resolved = await fetchJooxLyricById(topId);
      }
    }
  }

  return Response.json(
    {
      code: 200,
      lrc: { lyric: resolved?.lyric || "" },
      tlyric: { lyric: resolved?.tlyric || "" },
    },
    { status: 200, headers: corsHeaders }
  );
}

const SPECIAL_ROUTES: Record<string, string> = {
  "/fm_trash": "fm_trash",
  "/personal_fm": "personal_fm",
};

function resolveModuleName(apiPath: string): string {
  const clean = apiPath.replace(/\/+$/, "") || "/";
  if (SPECIAL_ROUTES[clean]) return SPECIAL_ROUTES[clean];
  return clean.replace(/^\/+/, "").replace(/\//g, "_");
}

export default async (req: Request, context: Context): Promise<Response> => {
  const reqUrl = new URL(req.url);
  let apiPath = reqUrl.pathname
    .replace(/^\/\.netlify\/functions\/music-api/, "")
    .replace(/^\/api(?=\/|$)/, "")
    .replace(/\/+$/, "");
  if (!apiPath.startsWith("/")) apiPath = `/${apiPath}`;
  const isReleaseRoute = apiPath === LATEST_RELEASE_PATH && ALLOWED_ROUTES.has(apiPath);
  const resolvedOrigin = extractRequestOrigin(req);
  if (!isReleaseRoute && (!resolvedOrigin || !isTrustedOrigin(resolvedOrigin))) {
    return Response.json(
      { code: 403, msg: "Forbidden Origin" },
      { status: 403, headers: { Vary: "Origin, Referer" } }
    );
  }

  const corsHeaders = isReleaseRoute
    ? { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" }
    : buildCorsHeaders(resolvedOrigin!);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "GET" && req.method !== "POST" && req.method !== "HEAD") {
    return Response.json(
      { code: 405, msg: "Method Not Allowed" },
      { status: 405, headers: corsHeaders }
    );
  }

  if (isReleaseRoute && req.method !== "GET") {
    return Response.json({ code: 405 }, { status: 405, headers: { ...corsHeaders, Allow: "GET, OPTIONS" } });
  }
  if (!isReleaseRoute && !verifyApiCredential(req, apiPath)) {
    return Response.json(
      { code: 401, msg: "Unauthorized" },
      { status: 401, headers: corsHeaders }
    );
  }

  const clientIp = extractClientIp(req, context);
  const rl = await checkIpRateLimit(clientIp, apiPath);
  const rateHeaders: Record<string, string> = {
    ...corsHeaders,
    "X-RateLimit-Tier": rl.tier,
    "X-RateLimit-Limit": String(rl.limit),
    "X-RateLimit-Remaining": String(rl.remaining),
  };
  if (!rl.allowed) {
    return Response.json(
      { code: 429, msg: "Too Many Requests" },
      {
        status: 429,
        headers: {
          ...rateHeaders,
          "Retry-After": String(rl.retryAfterSec),
        },
      }
    );
  }

  if (isReleaseRoute) return latestReleaseResponse(rateHeaders);

  if (apiPath === "/" || apiPath === "/health") {
    const commit = (process.env.COMMIT_REF || "").trim().slice(0, 7) || FALLBACK_BUILD_COMMIT;
    return Response.json(
      {
        ok: true,
        service: "xiaopang-naiwa-music-api",
        version: SERVICE_VERSION,
        commit,
      },
      { status: 200, headers: rateHeaders }
    );
  }

  return dispatchMusicApiRequest(req, apiPath, rateHeaders);
};

export async function readBoundedRequestText(
  req: Request,
  maxBytes: number = MAX_BODY_BYTES
): Promise<{ text: string; tooLarge: boolean }> {
  if (!req.body) {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).byteLength > maxBytes) {
      return { text: "", tooLarge: true };
    }
    return { text: raw, tooLarge: false };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) {
        return { text: "", tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), tooLarge: false };
}

export function isNoCookieFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1";
  }
  return false;
}

// The cloud function and authenticated Electron loopback server share the same
// music handlers. Only the desktop main process supplies local network settings.
export async function dispatchMusicApiRequest(
  req: Request,
  apiPath: string,
  rateHeaders: Record<string, string>,
  desktopNetwork?: { proxy?: string; realIP?: string }
): Promise<Response> {
  const reqUrl = new URL(req.url);
  // 检查请求体体积上限（防大包滥用）
  const declaredLen = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    return Response.json(
      { code: 413, msg: "Payload Too Large" },
      { status: 413, headers: rateHeaders }
    );
  }

  const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const params: Record<string, any> = Object.create(null);
  reqUrl.searchParams.forEach((value, key) => {
    if (!FORBIDDEN_PARAM_KEYS.has(key) && value.length <= 8192) {
      params[key] = value;
    }
  });

  if (req.method === "POST") {
    const contentType = req.headers.get("content-type") || "";
    try {
      const { text: rawText, tooLarge } = await readBoundedRequestText(req, MAX_BODY_BYTES);
      if (tooLarge) {
        return Response.json(
          { code: 413, msg: "Payload Too Large" },
          { status: 413, headers: rateHeaders }
        );
      }
      if (rawText.trim()) {
        if (contentType.includes("application/json")) {
          const jsonBody = JSON.parse(rawText);
          if (jsonBody && typeof jsonBody === "object" && !Array.isArray(jsonBody)) {
            for (const key of Object.keys(jsonBody)) {
              if (!FORBIDDEN_PARAM_KEYS.has(key)) {
                params[key] = jsonBody[key];
              }
            }
          }
        } else if (contentType.includes("application/x-www-form-urlencoded")) {
          const form = new URLSearchParams(rawText);
          form.forEach((value, key) => {
            if (!FORBIDDEN_PARAM_KEYS.has(key)) {
              params[key] = value;
            }
          });
        }
      }
    } catch {
      return Response.json(
        { code: 400, msg: "Malformed request body" },
        { status: 400, headers: rateHeaders }
      );
    }
  }

  // 严禁外部传入 proxy 或 realIP（含大小写变体）及原型链危险键滥用服务端做跳板/污染
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_PARAM_KEYS.has(key) || /^(proxy|realip)$/i.test(key)) {
      delete params[key];
    }
  }

  if (AUDIO_PROBE_ROUTES.has(apiPath)) {
    return handleMusicProbe(params, rateHeaders, { desktopProbe: Boolean(desktopNetwork) });
  }

  if (UNBLOCK_ROUTES.has(apiPath)) {
    return handleMusicUnblock(params, rateHeaders);
  }

  if (PLATFORM_BIND_ROUTES.has(apiPath)) {
    return handlePlatformBind(req, apiPath, params, rateHeaders);
  }

  if (EXTERNAL_PLAYLIST_ROUTES.has(apiPath)) {
    return handleExternalPlaylistImport(params, rateHeaders);
  }

  if (EXTERNAL_CATALOG_ROUTES.has(apiPath)) {
    if (apiPath === "/search/external") {
      return handleExternalMusicSearch(req, params, rateHeaders);
    }
    return handleExternalLyric(params, rateHeaders);
  }

  if (!ALLOWED_ROUTES.has(apiPath)) {
    return Response.json(
      { code: 404, msg: `Route not allowed: ${apiPath}` },
      { status: 404, headers: rateHeaders }
    );
  }

  const moduleName = resolveModuleName(apiPath);
  const apiFn = ncmApi[moduleName];
  if (typeof apiFn !== "function") {
    return Response.json(
      { code: 404, msg: `Unknown API route: ${apiPath}` },
      { status: 404, headers: rateHeaders }
    );
  }

  const headerCookies = parseCookieHeader(req.headers.get("cookie"));
  const noCookieEnabled = isNoCookieFlag(params.noCookie);
  const allowUserCookieHeader = !noCookieEnabled;
  const neteaseHeaderCookie = allowUserCookieHeader
    ? req.headers.get("x-netease-cookie")?.trim()
    : undefined;
  let mergedCookies: Record<string, string> = { ...headerCookies };
  if (neteaseHeaderCookie) {
    mergedCookies = { ...mergedCookies, ...parseCookieHeader(neteaseHeaderCookie) };
  }
  let cookieStr = mergeCookieString(mergedCookies, params.cookie);
  if (!cookieStr.includes("MUSIC_U=") && !cookieStr.includes("MUSIC_A=")) {
    const anon = await ensureAnonymousCookie();
    if (anon) {
      cookieStr = mergeCookieString(parseCookieHeader(anon), cookieStr);
    }
  }

  const callParams: Record<string, any> = {};
  for (const key of Object.keys(params)) {
    if (!FORBIDDEN_PARAM_KEYS.has(key) && !/^(proxy|realip)$/i.test(key)) {
      callParams[key] = params[key];
    }
  }
  callParams.cookie = cookieStr;
  callParams.realIP = desktopNetwork?.realIP || DEFAULT_CN_IP;
  if (desktopNetwork?.proxy) callParams.proxy = desktopNetwork.proxy;
  // Electron's default EAPI request can return -460 even for public full tracks.
  // Use the library's web player transport for desktop playback only. Keep the
  // same account, quality and preview metadata for the renderer's source checks.
  if (desktopNetwork && apiPath === "/song/url/v1") {
    callParams.crypto = "weapi";
    delete callParams.domain;
  }

  try {
    const result = await apiFn(callParams);
    let body = result?.body ?? {};
    const status = Number(result?.status) || 200;

    if (apiPath.startsWith("/song/url") || apiPath.startsWith("/song/download/url")) {
      body = upgradeNeteaseUrlsToHttps(body);
    }

    const resHeaders = new Headers(rateHeaders);
    resHeaders.set("Content-Type", "application/json; charset=utf-8");

    if (
      req.method === "GET" &&
      status === 200 &&
      ["/personalized", "/personalized/newsong", "/search/hot/detail", "/toplist", "/banner", "/top/playlist"].includes(
        apiPath
      )
    ) {
      resHeaders.set("Cache-Control", "public, max-age=60");
    } else {
      resHeaders.set("Cache-Control", "no-store");
    }

    // 仅在登录/登出认证类路由上按需回写 Set-Cookie，避免普通浏览接口不必要地透传 Cookie
    const setCookies: string[] = Array.isArray(result?.cookie) ? result.cookie : [];
    if (AUTH_COOKIE_ROUTES.has(apiPath) && !noCookieEnabled && setCookies.length > 0) {
      for (const rawCookie of setCookies) {
        if (typeof rawCookie === "string" && rawCookie.trim()) {
          const patched = rawCookie.includes("SameSite=")
            ? rawCookie
            : `${rawCookie}; SameSite=None; Secure`;
          resHeaders.append("Set-Cookie", patched);
        }
      }
    }

    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: resHeaders,
    });
  } catch (err: any) {
    const errStatus = Number(err?.status) || 500;
    const errBody = err?.body || {
      code: errStatus,
      msg: err?.message || "Upstream NetEase API request failed",
    };
    return new Response(typeof errBody === "string" ? errBody : JSON.stringify(errBody), {
      status: errStatus >= 200 && errStatus < 600 ? errStatus : 500,
      headers: {
        ...rateHeaders,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }
}

export const config: Config = {
  path: "/api/*",
  rateLimit: {
    windowLimit: 180,
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
    action: "rate_limit",
  },
};
