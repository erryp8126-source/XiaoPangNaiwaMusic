import { ref, shallowRef } from 'vue';

const REPO = 'https://github.com/erryp8126-source/XiaoPangNaiwaMusic/releases/';
const API = import.meta.env.VITE_RELEASE_API_URL ||
  'https://xiaopang-naiwa-music.netlify.app/api/app/latest-release';

export interface RemoteNotice {
  id: string;
  title: string;
  content: string;
}

export interface RemoteRelease {
  version: string;
  publishedAt: string;
  notes: string;
  apkUrl: string | null;
  apkMirrorUrl?: string | null;
  releaseUrl: string;
  notice?: RemoteNotice;
}

export const localAnnouncementVisible = ref(false);
export const manualRemoteRelease = shallowRef<RemoteRelease | null>(null);
export const remoteReleaseSnapshot = shallowRef<RemoteRelease | null>(null);

let inFlight: Promise<RemoteRelease | null> | undefined;
export function fetchRemoteRelease(): Promise<RemoteRelease | null> {
  inFlight ??= (async () => {
    const response = await fetch(API, { credentials: 'omit', signal: AbortSignal.timeout(7000) });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || typeof data !== 'object') return null;
    const string = (value: unknown, max: number) =>
      typeof value === 'string' ? value.slice(0, max).trim() : '';
    const apk = string(data.apkUrl, 2048);
    let apkMirrorUrl: string | null = null;
    try {
      const mirror = new URL(string(data.apkMirrorUrl, 2048));
      if (mirror.protocol === 'https:' && !mirror.username && !mirror.password &&
          !mirror.hash && /\.apk$/i.test(mirror.pathname)) {
        apkMirrorUrl = mirror.href;
      }
    } catch {
      // An unavailable mirror leaves the original APK as fallback.
    }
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
      releaseUrl: release.startsWith(REPO + 'tag/') ? release : REPO + 'latest',
      notice
    };
    remoteReleaseSnapshot.value = releaseInfo;
    return releaseInfo;
  })().catch(() => null).finally(() => { inFlight = undefined; });
  return inFlight;
}
