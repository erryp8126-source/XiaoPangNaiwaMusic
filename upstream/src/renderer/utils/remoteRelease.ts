import { ref, shallowRef } from 'vue';

const REPO = 'https://github.com/erryp8126-source/XiaoPangNaiwaMusic/releases/';
const API = import.meta.env?.VITE_RELEASE_API_URL ||
  'https://xiaopang-naiwa-music.netlify.app/api/app/latest-release';

export interface RemoteNotice {
  id: string;
  title: string;
  content: string;
}

const PRIVATE_OR_LOCAL_HOST_RE =
  /^(?:localhost|.*\.localhost|.*\.local|.*\.internal|\[?::1\]?|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\d{1,3}(?:\.\d{1,3}){3})$/i;

export function isTrustedApkMirrorUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const mirror = new URL(trimmed);
    if (mirror.protocol !== 'https:' || mirror.username || mirror.password || mirror.hash) {
      return false;
    }
    const host = mirror.hostname.toLowerCase();
    if (mirror.port || host.includes(':') || !host.includes('.') || PRIVATE_OR_LOCAL_HOST_RE.test(host)) return false;
    return /\.apk$/i.test(mirror.pathname);
  } catch {
    return false;
  }
}

export interface RemoteRelease {
  version: string;
  publishedAt: string;
  notes: string;
  apkUrl: string | null;
  apkMirrorUrl?: string | null;
  apkSha256?: string | null;
  releaseUrl: string;
  notice?: RemoteNotice;
}

export function verifiedApkDownload(info: RemoteRelease, original = false) {
  if (!info.apkSha256 || !/^[a-f0-9]{64}$/i.test(info.apkSha256)) return null;
  if (!info.apkUrl?.startsWith(REPO + 'download/') || !isTrustedApkMirrorUrl(info.apkUrl)) return null;
  const url = !original && isTrustedApkMirrorUrl(info.apkMirrorUrl) ? info.apkMirrorUrl! : info.apkUrl;
  return { url, sha256: info.apkSha256 };
}

export const localAnnouncementVisible = ref(false);
export const manualRemoteRelease = shallowRef<RemoteRelease | null>(null);
export const remoteReleaseSnapshot = shallowRef<RemoteRelease | null>(null);

let inFlight: Promise<RemoteRelease | null> | undefined;
export function fetchRemoteRelease(): Promise<RemoteRelease | null> {
  inFlight ??= (async () => {
    const response = await fetch(API, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(7000) });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || typeof data !== 'object') return null;
    const string = (value: unknown, max: number) =>
      typeof value === 'string' ? value.slice(0, max).trim() : '';
    const apk = string(data.apkUrl, 2048);
    const rawMirror = string(data.apkMirrorUrl, 2048);
    const apkMirrorUrl = isTrustedApkMirrorUrl(rawMirror) ? new URL(rawMirror).href : null;
    const rawSha = string(data.apkSha256, 128).toLowerCase();
    const apkSha256 = /^[a-f0-9]{64}$/.test(rawSha) ? rawSha : null;
    const release = string(data.releaseUrl, 2048);
    const id = string(data.notice?.id, 100);
    const title = string(data.notice?.title, 160);
    const content = string(data.notice?.content, 6000);
    const version = string(data.version, 100);
    const notice = id && title && content ? { id, title, content } : undefined;
    if (!version && !notice) return null;
    const releaseInfo = {
      version,
      publishedAt: string(data.publishedAt, 40),
      notes: string(data.notes, 12000),
      apkUrl: apk.startsWith(REPO + 'download/') && /\.apk$/i.test(apk) ? apk : null,
      apkMirrorUrl,
      apkSha256,
      releaseUrl: release.startsWith(REPO + 'tag/') ? release : REPO + 'latest',
      notice
    };
    remoteReleaseSnapshot.value = releaseInfo;
    return releaseInfo;
  })().catch(() => null).finally(() => { inFlight = undefined; });
  return inFlight;
}
