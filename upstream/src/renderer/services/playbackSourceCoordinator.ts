function isRestrictedAudioPreview(
  audio: { freeTrialInfo?: unknown; time?: unknown; dt?: unknown } | null | undefined,
  expectedMs = 0
): boolean {
  if (!audio) return false;
  if (audio.freeTrialInfo != null) return true;
  const actualMs = Number(audio.time);
  const targetMs = expectedMs || Number(audio.dt);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(targetMs) &&
    actualMs > 0 &&
    targetMs >= 90_000 &&
    actualMs * 100 < targetMs * 55
  );
}

function isCancelError(error: unknown): boolean {
  if (error == null) return false;
  const err = error as { code?: unknown; name?: unknown; isCancelled?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  return (
    Boolean(err.isCancelled) ||
    name === 'PlaybackCancelledError' ||
    name === 'AbortError' ||
    name === 'CanceledError' ||
    code === 'ERR_CANCELED' ||
    code === 'ABORT_ERR'
  );
}

function isServiceFaultError(error: unknown): boolean {
  if (error == null || isCancelError(error)) return false;
  const err = error as { code?: unknown; name?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  if (name === 'TimeoutError') return true;
  if (
    /^(?:ETIMEDOUT|ECONNABORTED|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return true;
  }
  const msg = typeof (err as { message?: unknown }).message === 'string'
    ? String((err as { message?: unknown }).message)
    : String(error);
  return /timeout|timed out|ECONN|ENOTFOUND|network|status code (429|5\d\d)/i.test(msg);
}

// Only explicit transport failures. A failed authorization, empty catalog or
// rejected preview must never become a network retry through its message text.
function isTransientResolveFailure(error: unknown): boolean {
  if (!error || isCancelError(error)) return false;
  const e = error as { code?: string; response?: { status?: number; data?: { code?: number } }; status?: number };
  const status = Number(e.response?.status ?? e.status);
  const business = Number(e.response?.data?.code);
  if (business && ![502, 503].includes(business)) return false;
  if (status) return status === 502 || status === 503;
  return ['ECONNRESET', 'EAI_AGAIN', 'ERR_NETWORK', 'ERR_AUDIO_NETWORK'].includes(e.code ?? '');
}

function isResolveTimeoutError(error: unknown, aborted: boolean): boolean {
  if (aborted || error == null || isCancelError(error)) return false;
  const err = error as { code?: unknown; name?: unknown; message?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  if (
    name === 'TimeoutError' ||
    /^(?:ETIMEDOUT|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(code)
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : String(error);
  return /timeout|timed out|ETIMEDOUT|ECONNABORTED/i.test(msg);
}

export const PLAYBACK_PROBE_TIMEOUT_MS = 1800;
export const PLAYBACK_MAX_CONCURRENT_SOURCES = 2;
export const VERIFIED_PLAYBACK_URL_TTL_MS = 4 * 60 * 1000;
export const TOTAL_PLAYBACK_BUDGET_MS = 8000;
// 原生播放要等解码器就绪才完成。只给已选中的音频留出缓冲时间，找源本身仍限时 8 秒。
export const NATIVE_STARTUP_WINDOW_MS = 10_000;
export const OFFICIAL_STABILITY_COOLDOWN_MS = 3 * 60 * 1000;
const PENDING_START_TAKEOVER_DELAY_MS = 2500;
export const EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS = 1600;
export const EARLY_OFFICIAL_PENDING_READY_WINDOW_MS = 1000;
const INDEPENDENT_SHORT_SLOT_GRACE_MS = 700;
export const POST_NEUTRAL_GD_INDEPENDENT_WINDOW_MS = 4300;
export const SOLE_ROTATING_TAIL_EXTENSION_MS = 450;
export const EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS = 200;
export const EARLY_PREFETCH_LOOKUP_DELAY_MS = 1800;
export const EARLY_QUEUED_PYNCMD_PREFETCH_LOOKUP_DELAY_MS = 3500;
export const MIN_REMAINING_BUDGET_FOR_EXHAUSTED_PREFETCH_MS = 800;
const MIN_REMAINING_BUDGET_AFTER_GRACE_MS = 2500;
const MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS = 1500;
const BUDGET_STALL_RECORD_MS = 2500;
const BUDGET_STALL_GLOBAL_FAULT_MS = 4000;
const EARLY_OFFICIAL_RETRY_MIN_BUDGET_MS = 12_000;
const EARLY_OFFICIAL_RETRY_MIN_ELAPSED_MS = 6_000;
const EARLY_OFFICIAL_RETRY_MIN_REMAINING_MS = 3_500;
const EARLY_OFFICIAL_RETRY_MIN_INDEPENDENT_FALLBACKS = 2;

export const NO_AVAILABLE_SOURCE_MESSAGE = '这首歌暂无可用音源';
export const IMPORT_LOCAL_FILE_LABEL = '导入本地文件';
export const PLAYBACK_BUDGET_TIMEOUT_MESSAGE = '播放加载超时，请点击重试';

const MAX_VERIFIED_CACHE_ENTRIES = 300;
const SHORT_TRACK_DURATION_THRESHOLD_MS = 30_000;
const MIN_VALID_AUDIO_BYTES = 800 * 1024;
const MIN_SHORT_TRACK_AUDIO_BYTES = 80 * 1024;
const AUDIO_EXT_REGEX = /\.(?:mp3|flac|m4a|aac|ogg|oga|wav|opus)(?:$|[?#])/i;
const DISALLOWED_TYPES = new Set([
  'text/html',
  'application/json',
  'application/xml',
  'application/javascript',
  'text/javascript',
  'text/plain',
  'text/xml',
  'text/css'
]);

export interface ResolvedCandidateAudio {
  url: string;
  source: string;
  strategy?: string;
  platform?: string;
  br?: number;
  size?: number;
  type?: string;
  encodeType?: string;
  level?: string;
  quality?: string;
  time?: number;
  dt?: number;
  freeTrialInfo?: unknown;
  verified?: boolean;
  fromOfficial?: boolean;
  fallbackFrom?: string;
  temporaryDowngrade?: boolean;
  requestedQuality?: string;
  effectiveQuality?: string;
  /** 仅内存态使用的 QQ songmid（用于真实起播门控后学习，绝不进入 verifiedCache 或普通来源偏好） */
  qqMid?: string;
}

export function resolveTemporaryDowngradeQuality(
  requestedQuality: string | null | undefined
): string | null {
  const normalized = String(requestedQuality || '').trim().toLowerCase();
  if (
    normalized === 'jymaster' ||
    normalized === 'sky' ||
    normalized === 'jyeffect' ||
    normalized === 'hires' ||
    normalized === 'lossless' ||
    normalized === 'exhigh'
  ) {
    return 'higher';
  }
  if (normalized === 'higher') {
    return 'standard';
  }
  return null;
}

/** A long song cannot be represented by a short announcement, even when the
 * service supplies the original duration as metadata. Match the Range probe. */
export function isUndersizedOfficialAudio(detail: { size?: unknown } | undefined, expectedMs: number) {
  const bytes = Number(detail?.size);
  return expectedMs >= 90_000 && bytes > 0 && bytes < MIN_VALID_AUDIO_BYTES;
}

interface OfficialQualityResponse {
  code?: number;
  data?: Array<Partial<ResolvedCandidateAudio> & {
    id?: number | string;
    code?: number;
    freeTrialPrivilege?: { cannotListenReason?: number };
  }>;
}

function sameOfficialTrack(response: OfficialQualityResponse, id: number) {
  const detail = Array.isArray(response?.data) && response.data.length === 1 ? response.data[0] : null;
  return detail && String(detail.id) === String(id) ? detail : null;
}

function sameAuthorizedTrack(response: OfficialQualityResponse, id: number) {
  const detail = sameOfficialTrack(response, id);
  if (response?.code !== 200 || !detail ||
      (detail.code != null && detail.code !== 200) ||
      Number(detail.freeTrialPrivilege?.cannotListenReason) > 0) return null;
  return detail;
}

/** One check per foreground selection. Share the original account, worker,
 * cancellation and deadline. Never turn a permission error into a retry. */
export function createOfficialStandardCheck(
  id: number, expectedMs: number, requested: string, isCurrent: () => boolean,
  onResponse?: (response: OfficialQualityResponse) => void
) {
  let attempted = false;
  return async (
    primary: OfficialQualityResponse,
    signal: AbortSignal,
    remainingMs: number,
    request: (timeoutMs: number) => Promise<OfficialQualityResponse>,
    refresh?: { forceRefresh?: boolean; storedAudio?: 'partial' | 'expired'; failedUrl?: string }
  ) => {
    // An expired link or partial cache makes the *first* lookup skip stored URLs.
    // It has not used its quality check yet. Keep forced retries excluded.
    if (refresh?.forceRefresh && !refresh.storedAudio) return null;
    if (attempted || signal.aborted || !Number.isFinite(remainingMs) || remainingMs < 350 ||
        !Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(expectedMs) || expectedMs < 90_000 ||
        !resolveTemporaryDowngradeQuality(requested)) return null;
    const first = sameAuthorizedTrack(primary, id);
    if (!first || first.level === 'standard') return null;
    const preview = isRestrictedAudioPreview(first, expectedMs);
    if (refresh?.failedUrl && first.url !== refresh.failedUrl) return null;
    if ((first.url && !refresh?.failedUrl && !preview && !isUndersizedOfficialAudio(first, expectedMs)) || !isCurrent()) return null;

    attempted = true;
    // A preview cannot start playback. Let the same-account standard lookup use
    // more of this worker's existing budget, without extending the race or retrying.
    const timeoutMs = Math.min(preview ? 2000 : 1200, Math.floor(remainingMs));
    const response = await request(timeoutMs);
    if (signal.aborted || !isCurrent()) return null;
    // An account error can arrive without a track. A different song's
    // permissions or trial metadata must never affect the current banner.
    const rows = response?.data;
    const noRows = rows == null || (Array.isArray(rows) && rows.length === 0);
    if (response && (noRows || sameOfficialTrack(response, id))) {
      onResponse?.(response);
    }
    const detail = sameAuthorizedTrack(response, id);
    if (!detail?.url || detail.url === refresh?.failedUrl || (detail.level && detail.level !== 'standard') ||
        isRestrictedAudioPreview(detail, expectedMs) || isUndersizedOfficialAudio(detail, expectedMs) ||
        !Number.isFinite(Number(detail.time)) || Math.abs(Number(detail.time) - expectedMs) > 10_000 ||
        isSuspiciousTrialAudioUrl(detail.url)) return null;
    try {
      const url = new URL(detail.url);
      if (url.protocol !== 'https:' || url.username || url.password) return null;
    } catch {
      return null;
    }
    return detail;
  };
}

export function isWeakOrDataSaverNetwork(
  connection?: { saveData?: boolean; rtt?: number; effectiveType?: string; downlink?: number },
  slowWindowActive = false
): boolean {
  const slowDownlink =
    typeof connection?.downlink === 'number' &&
    Number.isFinite(connection.downlink) &&
    connection.downlink > 0 &&
    connection.downlink < 0.5;
  return Boolean(
    slowWindowActive ||
      connection?.saveData ||
      (connection?.rtt ?? 0) >= 400 ||
      ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '') ||
      slowDownlink
  );
}

export function shouldEnableAndroidWeakNetOfficialRetryDowngrade(params: {
  isAndroid: boolean;
  bridgeSupportsTemporaryDowngrade: boolean;
  hasOfficialProvider: boolean;
  isNumericNetease: boolean;
  preserveSourceOrder: boolean;
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  isLocal: boolean;
  isPodcast: boolean;
  isDownloaded: boolean;
  isPrewarm: boolean;
  isOffline: boolean;
  hasCompleteHighQualityCache: boolean;
  hasPartialHighQualityCache: boolean;
  isWeakOrDataSaver: boolean;
  requestedQuality: string | null | undefined;
}): string | null {
  if (
    !params.isAndroid ||
    !params.bridgeSupportsTemporaryDowngrade ||
    !params.hasOfficialProvider ||
    !params.isNumericNetease ||
    params.preserveSourceOrder ||
    params.hasSongCustomConfig ||
    params.isExternalTrack ||
    params.useCustomApi ||
    params.isLocal ||
    params.isPodcast ||
    params.isDownloaded ||
    params.isPrewarm ||
    params.isOffline ||
    params.hasCompleteHighQualityCache ||
    params.hasPartialHighQualityCache ||
    !params.isWeakOrDataSaver
  ) {
    return null;
  }
  return resolveTemporaryDowngradeQuality(params.requestedQuality);
}

export function shouldEnableAndroidAutoGdYield(params: {
  isAndroid: boolean;
  sourceKey: string;
  effectiveSources: string[];
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  unblockEnabled: boolean;
}): boolean {
  if (
    !params.isAndroid ||
    params.hasSongCustomConfig ||
    params.isExternalTrack ||
    params.useCustomApi ||
    !params.unblockEnabled
  ) {
    return false;
  }
  if (params.sourceKey !== 'pyncmd' && params.sourceKey !== 'gdmusic') {
    return false;
  }
  return params.effectiveSources.some((s) => s === 'migu' || s === 'kugou' || s === 'kuwo');
}

export function shouldEnableAndroidAutoPrefetchReuse(params: {
  isAndroid: boolean;
  sourceKey: string;
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  unblockEnabled: boolean;
  isNumericNetease: boolean;
}): boolean {
  if (
    !params.isAndroid ||
    params.hasSongCustomConfig ||
    params.isExternalTrack ||
    params.useCustomApi ||
    !params.unblockEnabled ||
    !params.isNumericNetease
  ) {
    return false;
  }
  return params.sourceKey === 'migu' || params.sourceKey === 'kuwo';
}

export function shouldEnableAndroidKugouAutoStdFallback(params: {
  isAndroid: boolean;
  sourceKey: string;
  effectiveSources: string[];
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  unblockEnabled: boolean;
  isNumericNetease: boolean;
  isOffline?: boolean;
  isLocal?: boolean;
  isPodcast?: boolean;
  isDownloaded?: boolean;
  disallowQualityDowngrade?: boolean;
}): boolean {
  if (
    !params.isAndroid ||
    params.sourceKey !== 'kugou' ||
    params.hasSongCustomConfig ||
    params.isExternalTrack ||
    params.useCustomApi ||
    !params.unblockEnabled ||
    !params.isNumericNetease ||
    params.isOffline ||
    params.isLocal ||
    params.isPodcast ||
    params.isDownloaded ||
    params.disallowQualityDowngrade
  ) {
    return false;
  }
  const uniqueSources = Array.from(new Set(params.effectiveSources.filter(Boolean)));
  return uniqueSources.length > 1 && uniqueSources.includes('kugou');
}

export function shouldEnableAndroidEarlyOfficialRetry(params: {
  isAndroid: boolean;
  hasOfficialProvider: boolean;
  preserveSourceOrder: boolean;
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  isNumericNetease: boolean;
  isOffline: boolean;
}): boolean {
  return Boolean(
    params.isAndroid &&
    params.hasOfficialProvider &&
    !params.preserveSourceOrder &&
    !params.hasSongCustomConfig &&
    !params.isExternalTrack &&
    !params.useCustomApi &&
    params.isNumericNetease &&
    !params.isOffline
  );
}

interface AndroidAutoFirstRoundParams {
  isAndroid: boolean;
  preserveSourceOrder: boolean;
  hasSongCustomConfig: boolean;
  isExternalTrack: boolean;
  useCustomApi: boolean;
  unblockEnabled: boolean;
  isOffline: boolean;
  forceRefresh: boolean;
}

function isAndroidAutoFirstRoundEligible(params: AndroidAutoFirstRoundParams): boolean {
  return Boolean(
    params.isAndroid &&
    !params.preserveSourceOrder &&
    !params.hasSongCustomConfig &&
    !params.isExternalTrack &&
    !params.useCustomApi &&
    params.unblockEnabled &&
    !params.isOffline &&
    !params.forceRefresh
  );
}

export function shouldEnableAndroidPostNeutralGdWindow(params: AndroidAutoFirstRoundParams): boolean {
  return isAndroidAutoFirstRoundEligible(params);
}

export function shouldEnableAndroidSoleRotatingTailExtension(
  params: AndroidAutoFirstRoundParams
): boolean {
  return isAndroidAutoFirstRoundEligible(params);
}

export function shouldEnableAndroidExhaustedPyncmdHandoff(
  params: AndroidAutoFirstRoundParams & {
    isNumericNetease: boolean;
    fallbackProviderKeys: string[];
  }
): boolean {
  return Boolean(
    isAndroidAutoFirstRoundEligible(params) &&
    params.isNumericNetease &&
    params.fallbackProviderKeys.length > 1 &&
    params.fallbackProviderKeys.includes('pyncmd')
  );
}

export function shouldEnableAndroidEarlyOfficialPendingTakeover(
  params: AndroidAutoFirstRoundParams & {
    hasOfficialProvider: boolean;
    isNumericNetease: boolean;
    initialPositionSec: number;
  }
): boolean {
  return Boolean(
    isAndroidAutoFirstRoundEligible(params) &&
    params.hasOfficialProvider &&
    params.isNumericNetease &&
    !(params.initialPositionSec > 0)
  );
}

export interface SourceProviderDescriptor {
  key: string;
  isOfficial?: boolean;
  /** Only the foreground Android provider can recheck the same authorised track. */
  recoverStandard?: (failedUrl: string, signal: AbortSignal, remainingMs: number) => Promise<ResolvedCandidateAudio | null>;
  resolve: (ctx: {
    signal: AbortSignal;
    skipProbe: boolean;
    forceRefresh?: boolean;
    timeoutMs?: number;
    allowHardRejectExtension?: boolean;
    allowAutoPrefetchReuse?: boolean;
    allowKugouAutoStdFallback?: boolean;
    temporaryDowngrade?: boolean;
    downgradeQuality?: string;
    markNeutralSkip?: () => void;
  }) => Promise<ResolvedCandidateAudio | null>;
}

export interface ProbeAudioOptions {
  expectedDurationMs?: number;
  bitrateBps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ProbeAudioFn = (url: string, options?: ProbeAudioOptions) => Promise<boolean>;

// Only a timed-out probe may fall back to the decoder. Require two samples
// from the same live instance, never a static position restored after seeking.
export async function confirmLiveAudio(
  expectedMs: number,
  sample: () => { sound: object; position: number; duration: number } | null,
  intervalMs = 320
): Promise<boolean> {
  const before = sample();
  if (!before || !(expectedMs > 0) ||
      !(Math.abs(before.duration * 1000 - expectedMs) <= Math.max(1000, expectedMs * 0.08))) return false;
  await new Promise(resolve => setTimeout(resolve, intervalMs));
  const after = sample();
  return Boolean(after && after.sound === before.sound && after.duration === before.duration &&
    after.position > before.position + 0.08 && after.position < before.position + 2);
}

export type PlaybackPhase = 'switching' | 'resolving' | 'starting' | 'retrying';

export interface CoordinatorUiState {
  status: 'idle' | 'loading' | 'playing' | 'no-source' | 'timeout' | 'cancelled';
  message: string;
  actionLabel?: string;
  buffering: boolean;
  playLoading: boolean;
}

export interface PlayWithCoordinatorOptions {
  cacheKey: string;
  localCandidate?: ResolvedCandidateAudio;
  expectedDurationMs?: number;
  initialPositionSec?: number;
  budgetMs?: number;
  startupWindowMs?: number;
  canReplacePendingStart?: (url: string) => boolean;
  canRetryColdStart?: () => boolean;
  canRetryTimeout?: () => boolean;
  canRetryTransientResolve?: () => boolean;
  preserveSourceOrder?: boolean;
  preferredFallbackKey?: string | null;
  onProviderFailure?: (providerKey: string) => void;
  forceRefresh?: boolean;
  allowHardRejectExtension?: boolean;
  allowEarlyOfficialRetry?: boolean;
  allowPostNeutralGdWindow?: boolean;
  allowSoleRotatingTailExtension?: boolean;
  allowEarlyOfficialPendingTakeover?: boolean;
  isExhaustedPrefetchStillValid?: () => boolean;
  consumeExhaustedPrefetchFallback?: (ctx: {
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<ResolvedCandidateAudio | null>;
  officialTimeoutRetryDowngradeQuality?: string | null;
  externalSignal?: AbortSignal;
  officialProvider?: SourceProviderDescriptor | null;
  fallbackProviders: SourceProviderDescriptor[];
  probeUrl: ProbeAudioFn;
  startPlayer: (
    candidate: ResolvedCandidateAudio,
    seekTimeSec: number,
    signal: AbortSignal,
    reusedRemoteUrl?: boolean
  ) => Promise<void | 'autoplay-blocked' | 'paused'>;
  stopPlayer?: () => void;
  getPlayerPositionSec?: () => number;
  onStateChange?: (state: CoordinatorUiState) => void;
  onPhase?: (phase: PlaybackPhase) => void;
}

export interface PlayWithCoordinatorResult {
  outcome: 'playing' | 'no-source' | 'timeout' | 'cancelled';
  winner?: ResolvedCandidateAudio;
  winnerProviderKey?: string;
  fromCache: boolean;
  skippedProbe: boolean;
  switchedAfterFailure: boolean;
  preservedPositionSec: number;
  elapsedMs: number;
  maxObservedConcurrency: number;
  uiState: CoordinatorUiState;
}

export function isSuspiciousTrialAudioUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (!lower.includes('kuwo') && !lower.includes('kwcdn')) return false;
  return /(^|[/?&_=-])(audition|shiting|tishi|viptip|vip[_-]?tip|free[_-]?tip|notice|prompt|trylisten|try[_-]?listen|preview)([/?&_=.-]|$)/i.test(
    lower
  );
}

export function validateAudioProbeResponseHeaders(params: {
  statusCode: number;
  contentType: string | null;
  contentLength: string | null;
  contentRange: string | null;
  url?: string;
  expectedDurationMs?: number;
  bitrateBps?: number;
}): boolean {
  const { statusCode, contentType, contentLength, contentRange } = params;
  if (statusCode !== 200 && statusCode !== 206) return false;

  const mime = (contentType || '').split(';')[0]?.trim().toLowerCase() || '';
  if (!mime) {
    if (!AUDIO_EXT_REGEX.test(params.url || '')) return false;
  } else {
    if (DISALLOWED_TYPES.has(mime)) return false;
    if (
      mime.startsWith('text/') ||
      mime.startsWith('image/') ||
      mime.startsWith('multipart/') ||
      mime.startsWith('font/')
    ) {
      return false;
    }
    const isAudioMime =
      mime.startsWith('audio/') ||
      mime === 'application/ogg' ||
      mime === 'application/octet-stream' ||
      mime === 'binary/octet-stream' ||
      mime === 'video/mp4';
    if (!isAudioMime) return false;
  }

  let totalBytes: number | null = null;
  if (statusCode === 206) {
    const rawRange = (contentRange || '').trim();
    if (rawRange) {
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(rawRange);
      if (!m) return false;
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
        return false;
      }
      if (m[3] !== '*') {
        const total = Number(m[3]);
        if (!Number.isFinite(total) || total <= 0) return false;
        totalBytes = total;
      }
    }
  } else {
    const rawCl = (contentLength || '').trim();
    if (rawCl) {
      const parsed = Number(rawCl);
      if (!Number.isFinite(parsed) || parsed <= 0) return false;
      totalBytes = parsed;
    }
  }

  if (totalBytes !== null) {
    const expectedMs = Number(params.expectedDurationMs) || 0;
    const minBytes =
      expectedMs > 0 && expectedMs < SHORT_TRACK_DURATION_THRESHOLD_MS
        ? MIN_SHORT_TRACK_AUDIO_BYTES
        : MIN_VALID_AUDIO_BYTES;
    if (totalBytes < minBytes) return false;

    if (expectedMs >= 90_000) {
      const rawBr = Number(params.bitrateBps) || 0;
      const normalizedBps = rawBr > 0 ? (rawBr < 2000 ? rawBr * 1000 : rawBr) : 0;
      if (normalizedBps > 0) {
        const estimatedMs = (totalBytes * 8 * 1000) / normalizedBps;
        if (estimatedMs * 100 < expectedMs * 38) return false;
      } else {
        const minDurationBytes = Math.floor((expectedMs / 1000) * 4400);
        if (totalBytes < minDurationBytes) return false;
      }
    }
  }

  return true;
}

/**
 * Direct 1-byte Range probe (`Range: bytes=0-1`, 1.5–2s timeout, immediately cancels body download).
 * Used in Node/offline scripts/tests or CORS-enabled audio streams.
 */
export async function probeAudioUrlDirect(
  rawUrl: string,
  options: ProbeAudioOptions & { fetchImpl?: typeof fetch } = {}
): Promise<boolean> {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || isSuspiciousTrialAudioUrl(rawUrl)) {
    return false;
  }
  if (options.signal?.aborted) return false;
  const timeoutMs = Math.max(
    500,
    Math.min(2000, Number(options.timeoutMs) || PLAYBACK_PROBE_TIMEOUT_MS)
  );
  const fetchFn = options.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (typeof (timer as any)?.unref === 'function') {
    (timer as any).unref();
  }
  const onExternalAbort = () => ctrl.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const resp = await fetchFn(rawUrl, {
      method: 'GET',
      headers: {
        Range: 'bytes=0-1'
      },
      signal: ctrl.signal
    });
    await resp.body?.cancel?.().catch(() => {});
    return validateAudioProbeResponseHeaders({
      statusCode: resp.status,
      contentType: resp.headers.get('content-type'),
      contentLength: resp.headers.get('content-length'),
      contentRange: resp.headers.get('content-range'),
      url: rawUrl,
      expectedDurationMs: options.expectedDurationMs,
      bitrateBps: options.bitrateBps
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

interface VerifiedCacheRecord {
  candidate: ResolvedCandidateAudio;
  expiresAt: number;
  preparedAt?: number;
}

// Debounce reconnection so a short network flap cannot start another retry.
// A new selection or manual pause cancels the pending playback request.
export function waitForPlaybackNetwork(
  subscribe: (update: (online: boolean) => void) => () => void,
  signal: AbortSignal,
  settleMs = 450
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', abort);
      resolve(ok);
    };
    const abort = () => finish(false);
    const unsubscribe = subscribe(online => {
      clearTimeout(timer);
      if (online) timer = setTimeout(() => finish(true), settleMs);
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}

// HTML audio can stay in "playing" with an empty buffer after a network transition.
// Let the browser drain buffered data and resume normally before replacing the URL.
export function watchRemotePlayback(
  media: HTMLMediaElement,
  online: () => boolean,
  recover: (position: number) => void,
  stallMs = 7000,
  graceMs = 1800
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let position = 0;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const check = () => {
    timer = undefined;
    if (!online() || media.paused || media.ended || media.seeking ||
        Math.abs(media.currentTime - position) > 0.08 || media.readyState >= 3) return;
    dispose();
    recover(position);
  };
  const arm = (delay: number) => {
    clear();
    position = media.currentTime;
    if (online() && !media.paused && !media.ended) timer = setTimeout(check, delay);
  };
  const stalled = () => { if (!timer) arm(stallMs); };
  const restored = () => arm(graceMs);
  const progress = () => {
    if (timer && Math.abs(media.currentTime - position) > 0.08) clear();
  };
  const listeners = { waiting: stalled, stalled, timeupdate: progress, playing: clear,
    pause: clear, ended: clear, seeking: clear };
  const dispose = () => {
    clear();
    for (const [event, listener] of Object.entries(listeners)) media.removeEventListener(event, listener);
    window.removeEventListener('online', restored);
    window.removeEventListener('offline', clear);
  };
  for (const [event, listener] of Object.entries(listeners)) media.addEventListener(event, listener);
  window.addEventListener('online', restored);
  window.addEventListener('offline', clear);
  return dispose;
}

function isNonCacheableBoundCandidate(
  candidate: { source?: unknown; strategy?: unknown; platform?: unknown } | null | undefined
): boolean {
  if (!candidate) return false;
  return (
    candidate.source === 'qq-bound' ||
    candidate.strategy === 'qq-bound' ||
    candidate.platform === 'qq-bound'
  );
}

const PINNED_NON_ORDINARY_SOURCE_KEYS = new Set([
  'custom',
  'lx',
  'lxmusic',
  'qq-bound',
  'selfhosted',
  'local',
  'downloaded',
  'cache',
  'bilibili'
]);

const NON_ORDINARY_HOST_TLDS = new Set([
  'local',
  'internal',
  'localhost',
  'invalid',
  'lan',
  'home',
  'corp',
  'intranet',
  'localdomain'
]);

const INTERNAL_PRIVATE_AUDIO_ROUTE_RE =
  /^\/+(?:selfhosted|local(?:-file|-cover|-media)?|api\/(?:selfhosted|local))(?:\/|$)/i;

function isOrdinaryShortTtlCachedHttpCandidate(
  candidate: ResolvedCandidateAudio | null | undefined
): boolean {
  const rawUrl = typeof candidate?.url === 'string' ? candidate.url.trim() : '';
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || /^https?:\/\/[^/?#]*@/i.test(rawUrl)) {
    return false;
  }
  if (
    !candidate ||
    isNonCacheableBoundCandidate(candidate) ||
    Boolean(candidate.temporaryDowngrade) ||
    Boolean((candidate as any).fromDiskCache)
  ) {
    return false;
  }
  const fields = [candidate.source, candidate.strategy, candidate.platform];
  for (const raw of fields) {
    if (typeof raw !== 'string') continue;
    const norm = raw.trim().replace(/#verified$/i, '').toLowerCase();
    if (!norm) continue;
    if (
      PINNED_NON_ORDINARY_SOURCE_KEYS.has(norm) ||
      norm.startsWith('lx-') ||
      norm.startsWith('custom-') ||
      norm.startsWith('selfhosted')
    ) {
      return false;
    }
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host ||
      host.includes(':') ||
      host.startsWith('[') ||
      host.endsWith(']') ||
      host === 'localhost' ||
      host === 'cache-hit.naiwamusic.invalid' ||
      host === 'lvh.me' ||
      host.endsWith('.lvh.me') ||
      host === 'localtest.me' ||
      host.endsWith('.localtest.me') ||
      host.endsWith('.nip.io') ||
      host.endsWith('.sslip.io') ||
      host.endsWith('.xip.io')
    ) {
      return false;
    }
    const labels = host.split('.');
    if (labels.length < 2 || labels.some((label) => !label)) {
      return false;
    }
    const tld = labels[labels.length - 1]!;
    if (
      NON_ORDINARY_HOST_TLDS.has(tld) ||
      labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/i.test(label)) ||
      (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{2,59}$/.test(tld))
    ) {
      return false;
    }
    let decodedPath = parsed.pathname;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      // keep raw pathname if percent-encoding is malformed
    }
    if (
      INTERNAL_PRIVATE_AUDIO_ROUTE_RE.test(parsed.pathname) ||
      INTERNAL_PRIVATE_AUDIO_ROUTE_RE.test(decodedPath)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function stripAudioUrlFragment(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const hashIdx = trimmed.indexOf('#');
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  try {
    const parsed = new URL(withoutHash);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return withoutHash;
  }
}

function isSameAudioUrlIgnoringFragment(a: string, b: string): boolean {
  return stripAudioUrlFragment(a) === stripAudioUrlFragment(b);
}

interface PlaybackRequestTiming {
  transportRetried?: boolean;
  firstStartMs: number | null;
  previousMs: number;
  rotations: number;
  autoplayBlocked: boolean;
}

export class PlaybackSourceCoordinator {
  // Keep only coarse timings in memory. Never store URLs, track IDs or provider errors.
  private readonly timings: Array<{
    outcome: PlayWithCoordinatorResult['outcome'] | 'autoplay-blocked';
    firstStartMs: number | null;
    elapsedMs: number;
    rotations: number;
    retry: boolean;
    fromCache: boolean;
  }> = [];

  public recentTimings() {
    return this.timings.map(entry => ({ ...entry }));
  }

  private readonly nowFn: () => number;
  private readonly pendingStarts = new Map<AbortSignal, string>();

  // A player error also emits url_expired. While startPlayer is outstanding its
  // rejection already drives fallback, including any verified standby candidate.
  public ownsStartupError(url?: string): boolean {
    if (!url) return false;
    for (const activeUrl of this.pendingStarts.values()) {
      if (activeUrl === url) return true;
    }
    return false;
  }

  private readonly verifiedCache = new Map<string, VerifiedCacheRecord>();
  private cacheEpoch = 0;
  private authEpoch = 0;
  private qqBindEpoch = 0;
  private officialUnstableUntilMs = 0;
  private coldStartPending = true;
  private slowUntil = 0;
  private pendingStartTakeovers = 0;
  private postNeutralGdWindowGrants = 0;
  private postNeutralGdWindowWins = 0;
  private soleRotatingTailExtensions = 0;
  private soleRotatingTailExtensionWins = 0;
  private exhaustedPrefetchChecks = 0;
  private exhaustedPrefetchHits = 0;
  private exhaustedPrefetchWins = 0;
  private earlyPrefetchChecks = 0;
  private earlyPrefetchHits = 0;
  private earlyPrefetchWins = 0;
  private earlyOfficialPendingTakeovers = 0;
  private earlyOfficialPendingTakeoverWins = 0;

  // Read-only counters for QA/diagnostics (no URLs, track IDs, or user data).
  public getPendingStartTakeoverCount(): number {
    return this.pendingStartTakeovers;
  }

  public getPostNeutralGdWindowGrantCount(): number {
    return this.postNeutralGdWindowGrants;
  }

  public getPostNeutralGdWindowWinCount(): number {
    return this.postNeutralGdWindowWins;
  }

  public getSoleRotatingTailExtensionCount(): number {
    return this.soleRotatingTailExtensions;
  }

  public getSoleRotatingTailExtensionWinCount(): number {
    return this.soleRotatingTailExtensionWins;
  }

  public getExhaustedPrefetchCheckCount(): number {
    return this.exhaustedPrefetchChecks;
  }

  public getExhaustedPrefetchHitCount(): number {
    return this.exhaustedPrefetchHits;
  }

  public getExhaustedPrefetchWinCount(): number {
    return this.exhaustedPrefetchWins;
  }

  public getEarlyPrefetchCheckCount(): number {
    return this.earlyPrefetchChecks;
  }

  public getEarlyPrefetchHitCount(): number {
    return this.earlyPrefetchHits;
  }

  public getEarlyPrefetchWinCount(): number {
    return this.earlyPrefetchWins;
  }

  public getEarlyOfficialPendingTakeoverCount(): number {
    return this.earlyOfficialPendingTakeovers;
  }

  public getEarlyOfficialPendingTakeoverWinCount(): number {
    return this.earlyOfficialPendingTakeoverWins;
  }
  // 仅保存本次运行中各来源最近的表现。取消、切歌、未获胜的并行请求不计失败。
  private routeProfile = 'other';
  private routeGeneration = 0;
  private readonly profiles = new Map<string, Map<string, {
    score: number; at: number; recent: (number | null)[]
  }>>();

  public updatePlaybackRoute(profile: string, generation: number): void {
    if (!['vpn', 'proxy', 'wifi', 'cellular', 'other'].includes(profile) ||
        !Number.isSafeInteger(generation) || generation <= this.routeGeneration) return;
    if (this.routeGeneration || this.routeProfile !== profile) {
      this.clearAllCache();
      this.slowUntil = this.officialUnstableUntilMs = 0;
      // GD throttling applies across networks. Keep its shared backoff intact.
    }
    this.routeGeneration = generation;
    this.routeProfile = profile;
  }

  public getRouteStats() {
    return Array.from(this.profiles, ([profile, sources]) =>
      Array.from(sources, ([source, { recent }]) => {
        const successes = recent.filter((ms): ms is number => ms !== null);
        return {
          profile, source, attempts: recent.length, successes: successes.length,
          meanMs: successes.length
            ? Math.round(successes.reduce((sum, ms) => sum + ms, 0) / successes.length)
            : null
        };
      })
    ).flat();
  }

  // Both routes call GD Studio. Learn from real requests rather than periodic probes.
  private gdFailures = 0;
  private gdRetryAt = 0;

  private service(key: string) {
    const source = key.replace(/#verified$/, '');
    return ['pyncmd', 'gdmusic', 'qq', 'joox'].includes(source) ? 'gdstudio' : source;
  }

  private cooling(key: string) {
    return this.service(key) === 'gdstudio' && this.nowFn() < this.gdRetryAt;
  }

  private recordService(key: string, ok: boolean) {
    if (this.service(key) !== 'gdstudio') return;
    if (ok) {
      this.gdFailures = this.gdRetryAt = 0;
    } else if (!this.cooling(key) && ++this.gdFailures >= 3) {
      this.gdRetryAt = this.nowFn() + 60000;
      this.gdFailures = 0;
    }
  }

  private sourceScore(key: string): number {
    const previous = this.profiles.get(this.routeProfile)?.get(key);
    if (!previous) return 0;
    return previous.score * Math.max(0, 1 - (this.nowFn() - previous.at) / 300000);
  }

  private observe(key: string, ok: boolean, elapsed: number, epoch: number): void {
    if (epoch !== this.cacheEpoch) return;
    this.recordService(key, ok);
    let health = this.profiles.get(this.routeProfile);
    if (!health) this.profiles.set(this.routeProfile, health = new Map());
    if (!health.has(key) && health.size >= 64) health.delete(health.keys().next().value!);
    const recent = health.get(key)?.recent ?? [];
    recent.push(ok ? Math.max(0, elapsed) : null);
    if (recent.length > 20) recent.shift();
    const sample = ok ? 1 - Math.min(0.8, elapsed / 10000) : -1;
    health.set(key, { score: this.sourceScore(key) * 0.6 + sample * 0.4, at: this.nowFn(), recent });
  }

  private searchBudget(): number {
    const network = typeof navigator === 'undefined' ? undefined :
      (navigator as Navigator & { connection?: { rtt?: number; effectiveType?: string } }).connection;
    if (this.nowFn() < this.slowUntil || (network?.rtt ?? 0) >= 400 ||
        ['slow-2g', '2g', '3g'].includes(network?.effectiveType ?? '')) return 12000;
    return network?.rtt && network.rtt < 150 ? TOTAL_PLAYBACK_BUDGET_MS : 10000;
  }

  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public isInSlowWindow(): boolean {
    return this.nowFn() < this.slowUntil;
  }

  // Background work must not compete with the current stream or take over its controller.
  public canPrepareNext(
    connection?: { saveData?: boolean; rtt?: number; effectiveType?: string; downlink?: number },
    options?: { powerSavingMode?: boolean }
  ): boolean {
    if (options?.powerSavingMode) return false;
    const slowDownlink =
      typeof connection?.downlink === 'number' &&
      Number.isFinite(connection.downlink) &&
      connection.downlink > 0 &&
      connection.downlink < 0.5;
    return this.nowFn() >= this.slowUntil && !connection?.saveData && !slowDownlink &&
      (connection?.rtt ?? 0) < 400 && !['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '');
  }

  public async prepareNext(options: {
    cacheKey: string;
    expectedDurationMs: number;
    officialProvider: SourceProviderDescriptor | null;
    fallbackProviders: SourceProviderDescriptor[];
    preserveSourceOrder: boolean;
    preferredFallbackKey?: string | null;
    officialOnly?: boolean;
    signal: AbortSignal;
    valid: () => boolean;
    probe: (url: string, opts: ProbeAudioOptions) => Promise<boolean>;
  }): Promise<ResolvedCandidateAudio | null> {
    const { signal, cacheKey, expectedDurationMs } = options;
    const startEpoch = this.cacheEpoch;
    const active = () => !signal.aborted && options.valid() && this.cacheEpoch === startEpoch;
    if (!active()) return null;
    const cached = this.getCachedVerifiedUrl(cacheKey);
    if (cached) return cached;
    // Do not execute user plugins or account-bound resolvers speculatively.
    if (options.fallbackProviders.some(p => ['custom', 'lxMusic', 'qq-bound'].includes(p.key))) return null;
    if (options.officialOnly && !options.officialProvider) return null;
    const providers = options.officialOnly ? [] : [...options.fallbackProviders];
    if (!options.preserveSourceOrder) {
      const preferredKey = options.preferredFallbackKey
        ? options.preferredFallbackKey.replace(/#verified$/, '').toLowerCase()
        : null;
      const rank = (key: string) => {
        if (this.cooling(key)) return -2;
        const score = this.sourceScore(key);
        const norm = key.replace(/#verified$/, '').toLowerCase();
        if (preferredKey && norm === preferredKey && score >= 0) {
          return 1.5 + score * 0.25;
        }
        return score;
      };
      providers.sort((a, b) => rank(b.key) - rank(a.key));
    }
    if (options.officialProvider) providers.unshift(options.officialProvider);
    // One request at a time, without foreground retries or failure notifications.
    const maxProviders = options.officialOnly ? 1 : 2;
    for (const provider of providers.slice(0, maxProviders)) {
      if (!active()) break;
      try {
        const candidate = await provider.resolve({ signal, skipProbe: true, timeoutMs: 2800 });
        if (!active()) return null;
        if (!candidate?.url || isSuspiciousTrialAudioUrl(candidate.url) ||
            isRestrictedAudioPreview(candidate, expectedDurationMs)) continue;
        const ok = await options.probe(candidate.url, {
          expectedDurationMs, signal, bitrateBps: candidate.br, timeoutMs: 1800
        });
        if (!active()) return null;
        if (!ok) continue;
        this.setCachedVerifiedUrl(cacheKey, candidate, VERIFIED_PLAYBACK_URL_TTL_MS, true, startEpoch);
        return candidate;
      } catch {
        // Foreground playback retains its own source selection and retry budget.
      }
    }
    return null;
  }

  public getCachedVerifiedUrl(cacheKey: string): ResolvedCandidateAudio | null {
    if (!cacheKey) return null;
    const entry = this.verifiedCache.get(cacheKey);
    if (!entry) return null;
    if (this.nowFn() >= entry.expiresAt) {
      this.verifiedCache.delete(cacheKey);
      return null;
    }
    return { ...entry.candidate };
  }

  public hasNewerPreparation(cacheKey: string, expiredAt: number): boolean {
    // expiredAt=1 is the explicit refresh sentinel used for interrupted playback.
    return expiredAt > 1 && !!this.getCachedVerifiedUrl(cacheKey) &&
      (this.verifiedCache.get(cacheKey)?.preparedAt ?? 0) > expiredAt;
  }

  public setCachedVerifiedUrl(
    cacheKey: string,
    candidate: ResolvedCandidateAudio,
    ttlMs = VERIFIED_PLAYBACK_URL_TTL_MS,
    prepared = false,
    expectedEpoch?: number
  ): void {
    if (!cacheKey || !candidate?.url || isNonCacheableBoundCandidate(candidate)) return;
    if (expectedEpoch !== undefined && expectedEpoch !== this.cacheEpoch) return;
    if (this.verifiedCache.size >= MAX_VERIFIED_CACHE_ENTRIES && !this.verifiedCache.has(cacheKey)) {
      const oldest = this.verifiedCache.keys().next().value;
      if (oldest !== undefined) {
        this.verifiedCache.delete(oldest);
      }
    }
    this.verifiedCache.delete(cacheKey);
    this.verifiedCache.set(cacheKey, {
      candidate: { ...candidate, verified: true },
      preparedAt: prepared ? this.nowFn() : undefined,
      expiresAt: this.nowFn() + Math.max(1000, ttlMs)
    });
  }

  public getCacheEpoch(): number {
    return this.cacheEpoch;
  }

  public getAuthContextGeneration(): number {
    return this.authEpoch;
  }

  public getQqBindingGeneration(): number {
    return this.qqBindEpoch;
  }

  public bumpAuthContext(): number {
    this.authEpoch += 1;
    this.clearAllCache();
    return this.authEpoch;
  }

  public bumpQqBindingContext(): number {
    this.qqBindEpoch += 1;
    this.clearAllCache();
    return this.qqBindEpoch;
  }

  private invalidateCacheIfMatching(
    cacheKey: string,
    expectedEpoch: number,
    expectedUrl: string
  ): void {
    if (!cacheKey || !expectedUrl || this.cacheEpoch !== expectedEpoch) return;
    const current = this.verifiedCache.get(cacheKey);
    if (current && current.candidate.url === expectedUrl) {
      this.verifiedCache.delete(cacheKey);
    }
  }

  public invalidateCache(cacheKey: string): void {
    if (!cacheKey) return;
    this.verifiedCache.delete(cacheKey);
  }

  public invalidateSongCache(songId: string | number): void {
    const prefix = `${String(songId)}|`;
    for (const key of Array.from(this.verifiedCache.keys())) {
      if (key.startsWith(prefix)) {
        this.verifiedCache.delete(key);
      }
    }
  }

  public clearAllCache(): void {
    this.cacheEpoch += 1;
    this.verifiedCache.clear();
  }

  public isOfficialSourceStable(): boolean {
    return this.nowFn() >= this.officialUnstableUntilMs;
  }

  public recordOfficialSuccess(): void {
    this.officialUnstableUntilMs = 0;
  }

  public recordOfficialFailure(): void {
    this.officialUnstableUntilMs = this.nowFn() + OFFICIAL_STABILITY_COOLDOWN_MS;
  }

  public async playWithVerificationAndFallback(
    opts: PlayWithCoordinatorOptions
  ): Promise<PlayWithCoordinatorResult> {
    // One sample per request, even when a second attempt finishes after another song.
    const timing: PlaybackRequestTiming = {
      firstStartMs: null, previousMs: 0, rotations: 0, autoplayBlocked: false
    };
    const finish = (result: PlayWithCoordinatorResult, retry = false) => {
      const blocked = result.outcome === 'playing' && timing.autoplayBlocked;
      this.timings.push({
        outcome: blocked ? 'autoplay-blocked' : result.outcome,
        firstStartMs: timing.firstStartMs,
        elapsedMs: result.elapsedMs,
        rotations: timing.rotations,
        retry: retry || Boolean(timing.transportRetried),
        fromCache: result.fromCache
      });
      if (this.timings.length > 12) this.timings.shift();
      return result;
    };
    const mayRetry = opts.canRetryTimeout ?? (this.coldStartPending ? opts.canRetryColdStart : undefined);
    if (!mayRetry || opts.externalSignal?.aborted) {
      return finish(await this.playAttempt(opts, timing));
    }
    this.coldStartPending = false;
    const attemptState = {
      delivered: new Set<string>(),
      officialResolveTimedOut: false,
      earlyOfficialRetryStarted: false,
      timedOutKeys: new Set<string>(),
      timedOutServices: new Set<string>(),
      rotatedKeys: new Set<string>()
    };
    const firstEpoch = this.cacheEpoch;
    const first = await this.playAttempt({
      ...opts,
      budgetMs: opts.budgetMs ?? (opts.canRetryTimeout ? this.searchBudget() : undefined),
      onStateChange: state => {
        if (state.status !== 'timeout') opts.onStateChange?.(state);
      }
    }, timing, attemptState, false, mayRetry);
    if (firstEpoch === this.cacheEpoch && !first.fromCache && first.outcome !== 'cancelled' && first.elapsedMs >= 5500) {
      this.slowUntil = this.nowFn() + 90000;
    }
    if (first.outcome !== 'timeout' || timing.transportRetried) {
      if (first.outcome === 'timeout' && !opts.externalSignal?.aborted) opts.onStateChange?.(first.uiState);
      return finish(first);
    }
    if (opts.externalSignal?.aborted || !mayRetry()) {
      if (!opts.externalSignal?.aborted) opts.onStateChange?.(first.uiState);
      return finish(first);
    }
    // 每次点播只额外尝试一轮，不递归，不向 UI 发送中间超时。
    timing.previousMs = first.elapsedMs;
    timing.autoplayBlocked = false;
    const retry = await this.playAttempt({
      ...opts,
      budgetMs: opts.budgetMs ?? (opts.canRetryTimeout ? 10000 : undefined),
      initialPositionSec: first.preservedPositionSec,
      forceRefresh: true
    }, timing, attemptState, true, mayRetry);
    return finish({ ...retry, elapsedMs: first.elapsedMs + retry.elapsedMs }, true);
  }

  private async playAttempt(
    opts: PlayWithCoordinatorOptions,
    timing: PlaybackRequestTiming,
    attemptState = {
      delivered: new Set<string>(),
      officialResolveTimedOut: false,
      earlyOfficialRetryStarted: false,
      timedOutKeys: new Set<string>(),
      timedOutServices: new Set<string>(),
      rotatedKeys: new Set<string>()
    },
    retry = false,
    canRetryOnline?: () => boolean
  ): Promise<PlayWithCoordinatorResult> {
    const { delivered } = attemptState;
    const startEpoch = this.cacheEpoch;
    const startedAt = this.nowFn();
    const budgetMs = Math.max(200, Number(opts.budgetMs) || TOTAL_PLAYBACK_BUDGET_MS);
    const expectedDurationMs = Number(opts.expectedDurationMs) || 0;
    let preservedPosSec =
      Number.isFinite(opts.initialPositionSec) && (opts.initialPositionSec ?? 0) > 0
        ? Number(opts.initialPositionSec)
        : 0;
    let maxObservedConcurrency = 0;

    let uiState: CoordinatorUiState = {
      status: 'loading',
      message: '',
      buffering: true,
      playLoading: true
    };
    let masterAborted = false;
    let terminalStateEmitted = false;
    const emitState = (next: CoordinatorUiState) => {
      if (terminalStateEmitted) return;
      if (
        (next.status === 'playing' || next.status === 'loading') &&
        (masterAborted || opts.externalSignal?.aborted)
      ) {
        return;
      }
      if (
        next.status === 'cancelled' ||
        next.status === 'timeout' ||
        next.status === 'no-source'
      ) {
        terminalStateEmitted = true;
      }
      uiState = next;
      opts.onStateChange?.(next);
    };
    const emitPhase = (phase: PlaybackPhase) => {
      if (terminalStateEmitted || masterAborted || opts.externalSignal?.aborted) return;
      opts.onPhase?.(phase);
    };

    if (opts.externalSignal?.aborted) {
      const cancelledState: CoordinatorUiState = {
        status: 'cancelled',
        message: '',
        buffering: false,
        playLoading: false
      };
      emitState(cancelledState);
      return {
        outcome: 'cancelled',
        fromCache: false,
        skippedProbe: false,
        switchedAfterFailure: false,
        preservedPositionSec: preservedPosSec,
        elapsedMs: this.nowFn() - startedAt,
        maxObservedConcurrency: 0,
        uiState: cancelledState
      };
    }

    emitState(uiState);
    emitPhase(retry ? 'retrying' : 'resolving');

    const captureCurrentPosition = (): number => {
      try {
        const livePos = Number(opts.getPlayerPositionSec?.() ?? 0);
        if (Number.isFinite(livePos) && livePos > preservedPosSec) {
          preservedPosSec = livePos;
        }
      } catch {
        // ignore position read error
      }
      return preservedPosSec;
    };

    const masterAbort = new AbortController();
    let budgetTimedOut = false;
    let externallyCancelled = false;

    let resolveBudgetTimeout!: () => void;
    const budgetTimeoutPromise = new Promise<'__BUDGET_TIMEOUT__'>((resolve) => {
      resolveBudgetTimeout = () => resolve('__BUDGET_TIMEOUT__');
    });

    const startupWindow = Math.min(NATIVE_STARTUP_WINDOW_MS, Math.max(0, Number(opts.startupWindowMs) || 0));
    const hardDeadline = startedAt + budgetMs + startupWindow;
    let starting:
      | { deadline: number; signal: AbortSignal; cachedUrlToInvalidate?: string }
      | undefined;
    const startCandidate = async (
      candidate: ResolvedCandidateAudio,
      position: number,
      signal: AbortSignal,
      reusedRemoteUrl?: boolean,
      cachedUrlToInvalidate?: string
    ): Promise<void> => {
      if (timing.transportRetried && !transportContextValid()) onExternalAbort();
      if (masterAbort.signal.aborted || signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      timing.firstStartMs ??= timing.previousMs + (this.nowFn() - startedAt);
      emitPhase('starting');
      const attempt = {
        deadline: Math.min(this.nowFn() + startupWindow, hardDeadline),
        signal,
        cachedUrlToInvalidate
      };
      starting = attempt;
      this.pendingStarts.set(masterAbort.signal, candidate.url);
      try {
        const status = await opts.startPlayer(candidate, position, signal, reusedRemoteUrl);
        if (!signal.aborted && !masterAbort.signal.aborted) {
          if (status === 'paused') {
            externallyCancelled = true;
            masterAborted = true;
            masterAbort.abort();
            resolveBudgetTimeout();
            throw new DOMException('Aborted', 'AbortError');
          }
          timing.autoplayBlocked = status === 'autoplay-blocked';
        }
      } finally {
        if (starting === attempt) {
          starting = undefined;
          this.pendingStarts.delete(masterAbort.signal);
        }
      }
    };

    const expireBudget = () => {
      if (masterAbort.signal.aborted) return;
      if (starting?.signal === masterAbort.signal) {
        this.invalidateCache(opts.cacheKey);
      } else if (starting?.cachedUrlToInvalidate && !starting.signal.aborted) {
        this.invalidateCacheIfMatching(opts.cacheKey, startEpoch, starting.cachedUrlToInvalidate);
      }
      if (starting && !starting.signal.aborted) captureCurrentPosition();
      budgetTimedOut = true;
      masterAborted = true;
      masterAbort.abort();
      resolveBudgetTimeout();
    };
    // 只在原时限到达且播放器仍在加载时补足一次。后续换源不能无限延长等待。
    let budgetTimer = setTimeout(() => {
      const remaining = starting && !starting.signal.aborted ? starting.deadline - this.nowFn() : 0;
      if (startupWindow && remaining > 0) {
        budgetTimer = setTimeout(expireBudget, remaining);
        (budgetTimer as any).unref?.();
        return;
      }
      expireBudget();
    }, budgetMs);
    (budgetTimer as any).unref?.();

    const onExternalAbort = () => {
      if (!masterAbort.signal.aborted) {
        externallyCancelled = true;
        masterAborted = true;
        masterAbort.abort();
      }
      resolveBudgetTimeout();
    };
    opts.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const cleanupMaster = () => {
      starting = undefined;
      this.pendingStarts.delete(masterAbort.signal);
      clearTimeout(budgetTimer);
      opts.externalSignal?.removeEventListener('abort', onExternalAbort);
    };

    const buildTerminalResult = (): PlayWithCoordinatorResult => {
      if (externallyCancelled || opts.externalSignal?.aborted) {
        const cancelledState: CoordinatorUiState = {
          status: 'cancelled',
          message: '',
          buffering: false,
          playLoading: false
        };
        emitState(cancelledState);
        return {
          outcome: 'cancelled',
          fromCache: false,
          skippedProbe: false,
          switchedAfterFailure: false,
          preservedPositionSec: preservedPosSec,
          elapsedMs: this.nowFn() - startedAt,
          maxObservedConcurrency,
          uiState: cancelledState
        };
      }
      if (budgetTimedOut) {
        opts.stopPlayer?.();
        const timeoutState: CoordinatorUiState = {
          status: 'timeout',
          message: PLAYBACK_BUDGET_TIMEOUT_MESSAGE,
          actionLabel: IMPORT_LOCAL_FILE_LABEL,
          buffering: false,
          playLoading: false
        };
        emitState(timeoutState);
        return {
          outcome: 'timeout',
          fromCache: false,
          skippedProbe: false,
          switchedAfterFailure: false,
          preservedPositionSec: preservedPosSec,
          elapsedMs: this.nowFn() - startedAt,
          maxObservedConcurrency,
          uiState: timeoutState
        };
      }
      opts.stopPlayer?.();
      const noSourceState: CoordinatorUiState = {
        status: 'no-source',
        message: NO_AVAILABLE_SOURCE_MESSAGE,
        actionLabel: IMPORT_LOCAL_FILE_LABEL,
        buffering: false,
        playLoading: false
      };
      emitState(noSourceState);
      return {
        outcome: 'no-source',
        fromCache: false,
        skippedProbe: false,
        switchedAfterFailure: false,
        preservedPositionSec: preservedPosSec,
        elapsedMs: this.nowFn() - startedAt,
        maxObservedConcurrency,
        uiState: noSourceState
      };
    };

    // 主计时器和工作任务可能同时结束，只清理一次播放器和界面。
    let terminalResult: PlayWithCoordinatorResult | undefined;
    const makeTerminalResult = () => (terminalResult ??= buildTerminalResult());

    const startAuthEpoch = this.authEpoch;
    const startQqBindEpoch = this.qqBindEpoch;
    type PendingCacheProbe = {
      provider: SourceProviderDescriptor;
      candidate: ResolvedCandidateAudio;
      controller: AbortController;
      result: Promise<boolean>;
      startedAt: number;
    };
    // A failed cached load can leave an independent URL check already in flight.
    // Keep it local to this attempt and only let the original provider claim it.
    let probeHandoff: PendingCacheProbe | undefined;
    const recoveryIsCurrent = () =>
      this.cacheEpoch === startEpoch &&
      this.authEpoch === startAuthEpoch &&
      this.qqBindEpoch === startQqBindEpoch &&
      opts.canRetryTimeout?.() !== false;
    const transportContextValid = () => recoveryIsCurrent() && opts.canRetryTransientResolve?.() === true;
    let switchedDuringCachedTakeover = false;
    const excludeKeysInMainRace = new Set<string>();

    const selectSingleCachedStandbyProvider = (
      cached: ResolvedCandidateAudio
    ): SourceProviderDescriptor | null => {
      const cachedRawKey = String(
        cached.fromOfficial ? opts.officialProvider?.key || 'official' : cached.source || cached.platform || ''
      )
        .trim()
        .replace(/#verified$/i, '');
      const cachedService = cachedRawKey ? this.service(cachedRawKey.toLowerCase()) : '';
      const isOrdinaryStandbyProvider = (provider: SourceProviderDescriptor): boolean => {
        const cleanKey = provider.key.replace(/#verified$/i, '');
        const lowerKey = cleanKey.toLowerCase();
        if (
          provider.key.endsWith('#verified') ||
          Boolean((provider as any).__forceServerProbe) ||
          PINNED_NON_ORDINARY_SOURCE_KEYS.has(lowerKey) ||
          (!provider.isOfficial && this.cooling(provider.key))
        ) {
          return false;
        }
        const providerSvc = this.service(provider.key);
        return !cachedService || providerSvc !== cachedService;
      };

      const candidates: SourceProviderDescriptor[] = [];
      for (const fp of opts.fallbackProviders) {
        if (isOrdinaryStandbyProvider(fp)) candidates.push(fp);
      }
      if (candidates.length > 1) {
        const preferredKey = opts.preferredFallbackKey
          ? opts.preferredFallbackKey.replace(/#verified$/i, '').toLowerCase()
          : null;
        const rank = (key: string): number => {
          const score = this.sourceScore(key);
          const norm = key.replace(/#verified$/i, '').toLowerCase();
          if (preferredKey && norm === preferredKey && score >= 0) {
            return 1.5 + score * 0.25;
          }
          return score;
        };
        candidates.sort((a, b) => rank(b.key) - rank(a.key));
      }
      if (
        opts.officialProvider &&
        !cached.fromOfficial &&
        isOrdinaryStandbyProvider(opts.officialProvider)
      ) {
        if (this.isOfficialSourceStable()) {
          candidates.unshift(opts.officialProvider);
        } else {
          candidates.push(opts.officialProvider);
        }
      }
      return candidates[0] ?? null;
    };

    const runMainFlow = async (): Promise<PlayWithCoordinatorResult> => {
      // 1. Short-TTL Verified URL Cache Hit (instant < 5ms open)
      let forceRefresh = Boolean(opts.forceRefresh);
      if (!retry && (opts.localCandidate || !forceRefresh)) {
        const cached = opts.localCandidate ?? this.getCachedVerifiedUrl(opts.cacheKey);
        if (cached) {
          const initialSeekSec = captureCurrentPosition();
          const isShortTtlRemoteHttpHit = !opts.localCandidate && /^https?:/i.test(cached.url);
          const canGuardCachedPendingStart = Boolean(
            isShortTtlRemoteHttpHit &&
              opts.canReplacePendingStart &&
              !opts.preserveSourceOrder &&
              !forceRefresh &&
              (opts.initialPositionSec ?? 0) <= 0 &&
              initialSeekSec <= 0 &&
              preservedPosSec <= 0 &&
              isOrdinaryShortTtlCachedHttpCandidate(cached)
          );

          if (!canGuardCachedPendingStart) {
            try {
              await startCandidate(
                cached,
                initialSeekSec,
                masterAbort.signal,
                isShortTtlRemoteHttpHit
              );
              if (!masterAbort.signal.aborted) {
                const playingState: CoordinatorUiState = {
                  status: 'playing',
                  message: '',
                  buffering: false,
                  playLoading: false
                };
                emitState(playingState);
                return {
                  outcome: 'playing',
                  winner: cached,
                  fromCache: true,
                  skippedProbe: true,
                  switchedAfterFailure: false,
                  preservedPositionSec: preservedPosSec,
                  elapsedMs: this.nowFn() - startedAt,
                  maxObservedConcurrency: 0,
                  uiState: playingState
                };
              }
            } catch {
              if (masterAbort.signal.aborted) {
                return makeTerminalResult();
              }
              this.invalidateCache(opts.cacheKey);
              emitPhase('switching');
              forceRefresh = true;
            }
          } else {
            if (masterAbort.signal.aborted || opts.externalSignal?.aborted) {
              return makeTerminalResult();
            }
            const cachePlayCtrl = new AbortController();
            const standbyCtrl = new AbortController();
            let standbyTimer: ReturnType<typeof setTimeout> | undefined;
            let cacheSettled = false;
            let cacheReadyWon = false;
            let takeoverSelected:
              | { candidate: ResolvedCandidateAudio; providerKey: string; startedAt: number }
              | undefined;
            let standbyObservedConcurrency = 0;
            const checking: { current?: PendingCacheProbe } = {};

            const canSwitchFromPendingCachedStart = (): boolean =>
              !cacheReadyWon &&
              !masterAbort.signal.aborted &&
              !opts.externalSignal?.aborted &&
              !cachePlayCtrl.signal.aborted &&
              this.cacheEpoch === startEpoch &&
              this.authEpoch === startAuthEpoch &&
              this.qqBindEpoch === startQqBindEpoch &&
              captureCurrentPosition() <= 0 &&
              preservedPosSec <= 0 &&
              Boolean(opts.canReplacePendingStart?.(cached.url));

            const isCachedTakeoverStillAllowed = (): boolean =>
              !cacheSettled && canSwitchFromPendingCachedStart();

            const cleanupStandbyOnly = () => {
              if (standbyTimer !== undefined) {
                clearTimeout(standbyTimer);
                standbyTimer = undefined;
              }
              if (!standbyCtrl.signal.aborted) {
                standbyCtrl.abort();
              }
            };

            const cleanupCachedTakeover = (abortCachePlay: boolean) => {
              cacheSettled = true;
              cleanupStandbyOnly();
              if (abortCachePlay && !cachePlayCtrl.signal.aborted) {
                cachePlayCtrl.abort();
              }
            };

            let resolveAbortOutcome!: (value: { kind: 'master-aborted' }) => void;
            const abortOutcome = new Promise<{ kind: 'master-aborted' }>((resolve) => {
              resolveAbortOutcome = resolve;
            });
            const onMasterAbortForCachedGuard = () => {
              cleanupCachedTakeover(true);
              resolveAbortOutcome({ kind: 'master-aborted' });
            };
            if (masterAbort.signal.aborted) {
              onMasterAbortForCachedGuard();
            } else {
              masterAbort.signal.addEventListener('abort', onMasterAbortForCachedGuard, {
                once: true
              });
            }

            try {
              const cachePlayOutcome = startCandidate(
                cached,
                initialSeekSec,
                cachePlayCtrl.signal,
                true,
                cached.url
              ).then(
                () => {
                  if (
                    !masterAbort.signal.aborted &&
                    !opts.externalSignal?.aborted &&
                    !cachePlayCtrl.signal.aborted
                  ) {
                    cacheReadyWon = true;
                    cacheSettled = true;
                  }
                  return { kind: 'cache-ready' as const };
                },
                (error) => {
                  cacheSettled = true;
                  return { kind: 'cache-error' as const, error };
                }
              );

              const takeoverOutcome = new Promise<{ kind: 'takeover' }>((resolveTakeover) => {
                // Android posts the load to the main thread. Its first snapshot can still
                // describe the previous track. Check the live player only at the deadline.
                if (masterAbort.signal.aborted) return;
                standbyTimer = setTimeout(() => {
                  standbyTimer = undefined;
                  if (!isCachedTakeoverStillAllowed()) return;
                  const liveRemainingBudgetMs = Math.max(0, startedAt + budgetMs - this.nowFn());
                  if (liveRemainingBudgetMs < MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS) return;
                  const standbyProvider = selectSingleCachedStandbyProvider(cached);
                  if (!standbyProvider) return;

                  const fullTimeout = Math.min(budgetMs, budgetMs >= 10000 ? 8000 : 6500);
                  const resolveTimeoutMs = Math.max(1, Math.min(fullTimeout, liveRemainingBudgetMs));
                  const standbyKey = standbyProvider.key.replace(/#verified$/i, '');
                  const standbyStartedAt = this.nowFn();
                  standbyObservedConcurrency = 2;
                  if (maxObservedConcurrency < 2) {
                    maxObservedConcurrency = 2;
                  }

                  void (async () => {
                    try {
                      const rawCand = await standbyProvider.resolve({
                        signal: standbyCtrl.signal,
                        skipProbe: true,
                        forceRefresh: false,
                        timeoutMs: resolveTimeoutMs
                      });
                      if (
                        standbyCtrl.signal.aborted ||
                        !isCachedTakeoverStillAllowed() ||
                        !rawCand?.url
                      ) {
                        return;
                      }
                      const cand: ResolvedCandidateAudio = {
                        ...rawCand,
                        source: rawCand.source || standbyProvider.key,
                        fromOfficial: Boolean(standbyProvider.isOfficial || rawCand.fromOfficial)
                      };
                      if (
                        !isOrdinaryShortTtlCachedHttpCandidate(rawCand) ||
                        !isOrdinaryShortTtlCachedHttpCandidate(cand) ||
                        isSameAudioUrlIgnoringFragment(cand.url, cached.url) ||
                        isSuspiciousTrialAudioUrl(cand.url) ||
                        isRestrictedAudioPreview(cand, expectedDurationMs)
                      ) {
                        return;
                      }
                      delivered.add(standbyKey);
                      const remainingForProbe = Math.max(0, startedAt + budgetMs - this.nowFn());
                      if (remainingForProbe <= 0) return;
                      const result = opts
                        .probeUrl(cand.url, {
                          expectedDurationMs,
                          bitrateBps: cand.br,
                          timeoutMs: Math.min(PLAYBACK_PROBE_TIMEOUT_MS, remainingForProbe),
                          signal: standbyCtrl.signal
                        })
                        .catch(() => false);
                      checking.current = {
                        provider: standbyProvider,
                        candidate: cand,
                        controller: standbyCtrl,
                        result,
                        startedAt: standbyStartedAt
                      };
                      const probePassed = await result;
                      if (!probePassed) checking.current = undefined;
                      if (
                        !probePassed ||
                        standbyCtrl.signal.aborted ||
                        !isCachedTakeoverStillAllowed()
                      ) {
                        return;
                      }
                      takeoverSelected = {
                        candidate: { ...cand, verified: true },
                        providerKey: standbyKey,
                        startedAt: standbyStartedAt
                      };
                      resolveTakeover({ kind: 'takeover' });
                    } catch {
                      // Single standby failed/aborted: keep original cached start undisturbed.
                    }
                  })();
                }, PENDING_START_TAKEOVER_DELAY_MS);
                (standbyTimer as any).unref?.();
              });

              let cachedRace = await Promise.race([cachePlayOutcome, takeoverOutcome, abortOutcome]);
              if (cachedRace.kind === 'cache-error' && checking.current && !masterAbort.signal.aborted) {
                // The failed player may have left its pending state. Use the live request
                // intent when available, but never reuse a zero-position probe after seek.
                if (!recoveryIsCurrent()) {
                  onExternalAbort();
                } else if (
                  captureCurrentPosition() <= 0 &&
                  (opts.canRetryTimeout || canSwitchFromPendingCachedStart())
                ) {
                  probeHandoff = checking.current;
                }
              }
              if (!probeHandoff) cleanupStandbyOnly();

              if (
                cachedRace.kind === 'master-aborted' ||
                masterAbort.signal.aborted ||
                opts.externalSignal?.aborted
              ) {
                cleanupCachedTakeover(true);
                return makeTerminalResult();
              }
              if (cacheReadyWon) {
                cachedRace = { kind: 'cache-ready' };
              } else if (cachedRace.kind === 'takeover' && !canSwitchFromPendingCachedStart()) {
                takeoverSelected = undefined;
                cachedRace = await Promise.race([cachePlayOutcome, abortOutcome]);
                if (
                  cachedRace.kind === 'master-aborted' ||
                  masterAbort.signal.aborted ||
                  opts.externalSignal?.aborted
                ) {
                  cleanupCachedTakeover(true);
                  return makeTerminalResult();
                }
              }

              cacheSettled = true;

              if (cachedRace.kind === 'cache-ready') {
                if (
                  !masterAbort.signal.aborted &&
                  !opts.externalSignal?.aborted &&
                  !cachePlayCtrl.signal.aborted
                ) {
                  const playingState: CoordinatorUiState = {
                    status: 'playing',
                    message: '',
                    buffering: false,
                    playLoading: false
                  };
                  emitState(playingState);
                  return {
                    outcome: 'playing',
                    winner: cached,
                    fromCache: true,
                    skippedProbe: true,
                    switchedAfterFailure: false,
                    preservedPositionSec: preservedPosSec,
                    elapsedMs: this.nowFn() - startedAt,
                    maxObservedConcurrency: standbyObservedConcurrency,
                    uiState: playingState
                  };
                }
                return makeTerminalResult();
              }

              if (cachedRace.kind === 'cache-error') {
                if (masterAbort.signal.aborted || opts.externalSignal?.aborted) {
                  return makeTerminalResult();
                }
                this.invalidateCacheIfMatching(opts.cacheKey, startEpoch, cached.url);
                emitPhase('switching');
                if (probeHandoff && !recoveryIsCurrent()) {
                  onExternalAbort();
                  return makeTerminalResult();
                }
                forceRefresh = true;
              } else if (takeoverSelected) {
                // Abort old hung cached load so its late callbacks can never resurrect.
                this.pendingStartTakeovers += 1;
                switchedDuringCachedTakeover = true;
                this.invalidateCacheIfMatching(opts.cacheKey, startEpoch, cached.url);
                if (!cachePlayCtrl.signal.aborted) {
                  cachePlayCtrl.abort();
                }
                if (masterAbort.signal.aborted || opts.externalSignal?.aborted) {
                  return makeTerminalResult();
                }
                emitPhase('switching');
                if (masterAbort.signal.aborted || opts.externalSignal?.aborted) {
                  return makeTerminalResult();
                }

                const chosen = takeoverSelected;
                const replacementCtrl = new AbortController();
                const forwardMasterToReplacement = () => {
                  if (!replacementCtrl.signal.aborted) replacementCtrl.abort();
                };
                masterAbort.signal.addEventListener('abort', forwardMasterToReplacement, {
                  once: true
                });
                if (masterAbort.signal.aborted || opts.externalSignal?.aborted) {
                  masterAbort.signal.removeEventListener('abort', forwardMasterToReplacement);
                  if (!replacementCtrl.signal.aborted) replacementCtrl.abort();
                  return makeTerminalResult();
                }
                try {
                  const replacementOutcome = startCandidate(
                    chosen.candidate,
                    captureCurrentPosition(),
                    replacementCtrl.signal,
                    false
                  ).then(
                    () => ({ kind: 'replacement-ready' as const }),
                    (error) => ({ kind: 'replacement-error' as const, error })
                  );
                  const replacementRace = await Promise.race([replacementOutcome, abortOutcome]);
                  if (
                    replacementRace.kind === 'replacement-ready' &&
                    !masterAbort.signal.aborted &&
                    !opts.externalSignal?.aborted &&
                    !replacementCtrl.signal.aborted
                  ) {
                    this.observe(chosen.providerKey, true, this.nowFn() - chosen.startedAt, startEpoch);
                    const finalWinner: ResolvedCandidateAudio = {
                      ...chosen.candidate,
                      verified: true
                    };
                    if (finalWinner.fromOfficial) {
                      if (this.cacheEpoch === startEpoch) this.recordOfficialSuccess();
                    }
                    if (!finalWinner.temporaryDowngrade) {
                      this.setCachedVerifiedUrl(
                        opts.cacheKey,
                        finalWinner,
                        VERIFIED_PLAYBACK_URL_TTL_MS,
                        false,
                        startEpoch
                      );
                    }
                    const playingState: CoordinatorUiState = {
                      status: 'playing',
                      message: '',
                      buffering: false,
                      playLoading: false
                    };
                    emitState(playingState);
                    return {
                      outcome: 'playing',
                      winner: finalWinner,
                      winnerProviderKey: chosen.providerKey,
                      fromCache: false,
                      skippedProbe: false,
                      switchedAfterFailure: true,
                      preservedPositionSec: preservedPosSec,
                      elapsedMs: this.nowFn() - startedAt,
                      maxObservedConcurrency: Math.max(maxObservedConcurrency, 2),
                      uiState: playingState
                    };
                  }
                  if (
                    replacementRace.kind === 'master-aborted' ||
                    masterAbort.signal.aborted ||
                    opts.externalSignal?.aborted
                  ) {
                    if (!replacementCtrl.signal.aborted) {
                      replacementCtrl.abort();
                    }
                    return makeTerminalResult();
                  }
                  if (!replacementCtrl.signal.aborted) {
                    replacementCtrl.abort();
                  }
                  if (chosen.candidate.fromOfficial) {
                    if (this.cacheEpoch === startEpoch) this.recordOfficialFailure();
                  } else {
                    opts.onProviderFailure?.(chosen.providerKey);
                  }
                  excludeKeysInMainRace.add(chosen.providerKey);
                  captureCurrentPosition();
                  emitPhase('switching');
                  forceRefresh = true;
                } finally {
                  masterAbort.signal.removeEventListener('abort', forwardMasterToReplacement);
                }
              }
            } finally {
              masterAbort.signal.removeEventListener('abort', onMasterAbortForCachedGuard);
            }
          }
        }
      }

      // 2. Deconflict back-to-back GDStudio sources (pyncmd + gdmusic) so max-2 race hits independent upstreams first
      const fallbackList: SourceProviderDescriptor[] = opts.fallbackProviders.filter(
        (p) => !excludeKeysInMainRace.has(p.key.replace(/#verified$/i, ''))
      );
      if (!opts.preserveSourceOrder) {
        const pinned = new Set(['custom', 'lxMusic', 'qq-bound']);
        const preferredKey = opts.preferredFallbackKey
          ? opts.preferredFallbackKey.replace(/#verified$/, '').toLowerCase()
          : null;
        // 本轮曾经返回正常长度链接的源优先，仍重新解析并执行校验。不要复用失败的链接。
        const priority = (key: string) => {
          if (this.cooling(key)) return -2;
          if (retry && delivered.has(key)) return 2;
          const score = this.sourceScore(key);
          const norm = key.replace(/#verified$/, '').toLowerCase();
          const timedOutInFirst = retry && attemptState.timedOutKeys.has(key);
          const serviceTimedOutInFirst = retry && attemptState.timedOutServices.has(this.service(key));
          if (preferredKey && norm === preferredKey && score >= 0 && !pinned.has(key) && !timedOutInFirst) {
            return 1.5 + score * 0.25;
          }
          if (timedOutInFirst) {
            return -1 + Math.min(0, score);
          }
          if (serviceTimedOutInFirst) {
            return -0.5 + Math.min(0, score);
          }
          if (
            retry &&
            delivered.size === 0 &&
            key === opts.fallbackProviders[0]?.key &&
            score >= 0
          ) {
            return 1;
          }
          return score;
        };
        const ranked = fallbackList.filter(p => !pinned.has(p.key))
          .sort((a, b) => priority(b.key) - priority(a.key));
        let index = 0;
        for (let i = 0; i < fallbackList.length; i++) {
          if (!pinned.has(fallbackList[i].key)) fallbackList[i] = ranked[index++];
        }
      }
      let officialAttemptedAndFailed = false;
      if (opts.officialProvider) {
        const officialCleanKey = opts.officialProvider.key.replace(/#verified$/i, '');
        if (excludeKeysInMainRace.has(officialCleanKey)) {
          officialAttemptedAndFailed = true;
        } else if (retry && attemptState.earlyOfficialRetryStarted) {
          // 首轮慢网窗口已提前消耗掉唯一一次官方重试，第二轮去重避免出现第三次官方请求。
          officialAttemptedAndFailed = !delivered.has(opts.officialProvider.key);
        } else {
          // 首轮官方接口未给出可用地址时，重试先让两个备用源并发，保留官方兜底；
          // 若首轮官方仅因轮换计时器或明确请求超时未返回，重试保留首位官方并发位，另一位仍跑独立备用源。
          const defer =
            retry &&
            !delivered.has(opts.officialProvider.key) &&
            !attemptState.officialResolveTimedOut &&
            !opts.preserveSourceOrder;
          fallbackList.splice(defer ? PLAYBACK_MAX_CONCURRENT_SOURCES : 0, 0, opts.officialProvider);
          officialAttemptedAndFailed = defer;
        }
      }

      if (masterAbort.signal.aborted) {
        return makeTerminalResult();
      }
      if (fallbackList.length === 0) {
        return makeTerminalResult();
      }

      // 3. Multi-source race (max concurrency <= 2) + Play-then-Verify ("先放再验")
      return await new Promise<PlayWithCoordinatorResult>((resolveRace) => {
        let settled = false;
        let nextIdx = 0;
        let patientAssigned = false;
        let patientActive = false;
        let patientService: string | null = null;
        let independentShortGraceUsed = false;
        let patientNeutralSkippedGd = false;
        let postNeutralGdWindowUsed = false;
        let soleRotatingTailExtensionUsed = false;
        let earlyOfficialPendingTakeoverUsed = false;
        let exhaustedPrefetchAttempted = false;
        let earlyPrefetchAttempted = false;
        let earlyPrefetchActive = false;
        let earlyPrefetchHitConsumed = false;
        let prefetchLookupInFlight = false;
        let earlyPrefetchTimer: ReturnType<typeof setTimeout> | undefined;
        let earlyPrefetchTimerTargetMs: number | null = null;
        let pyncmdNormallyAttempted = false;
        let pyncmdFirstAttemptExited = false;
        let anyNormalCandidateProduced = false;
        const clearEarlyPrefetchTimer = () => {
          if (earlyPrefetchTimer !== undefined) {
            clearTimeout(earlyPrefetchTimer);
            earlyPrefetchTimer = undefined;
          }
          earlyPrefetchTimerTargetMs = null;
        };
        let inFlight = 0;
        let optimisticClaimed = false;
        let optimisticVerifiedAndFinishing = false;
        let optimisticFailed = false;
        let switchedAfterFailure = switchedDuringCachedTakeover;
        let switchingInProgress = false;
        let officialFirstAttemptExited = false;
        const attemptedFallbackServices = new Set<string>();
        const retriedServerProbeKeys = new Set<string>();
        const sourceStarts = new Map<
          ResolvedCandidateAudio,
          {
            key: string;
            at: number;
            postNeutralWindow?: boolean;
            soleRotatingTailExtended?: boolean;
            skipHealthObserve?: boolean;
            earlyPrefetch?: boolean;
            earlyOfficialPendingTakeoverTarget?: boolean;
            queueStandardStandby?: () => number | undefined;
          }
        >();
        const resolvingWorkers = new Map<
          AbortController,
          { key: string; service: string; at: number; isOfficial: boolean; longSlot: boolean }
        >();
        const hasOtherLongIndependentResolving = (currentService: string): boolean =>
          Array.from(resolvingWorkers.values()).some(
            (w) =>
              !w.isOfficial &&
              w.longSlot &&
              w.service !== currentService &&
              !['custom', 'lxMusic', 'qq-bound'].includes(w.key)
          );
        const hasQueuedIndependentFallback = (currentService: string): boolean => {
          for (let i = nextIdx; i < fallbackList.length; i++) {
            const queued = fallbackList[i]!;
            const queuedKey = queued.key.replace(/#verified$/, '');
            if (
              queued.isOfficial ||
              queued.key.endsWith('#verified') ||
              Boolean((queued as any).__forceServerProbe) ||
              ['custom', 'lxMusic', 'qq-bound'].includes(queuedKey)
            ) {
              continue;
            }
            const queuedService = this.service(queued.key);
            if (queuedService !== currentService && !isServiceRunning(queuedService)) {
              return true;
            }
          }
          return false;
        };
        let requestTimedOut = false;

        const activeWorkerControllers = new Set<AbortController>();
        const standbyVerifiedQueue: ResolvedCandidateAudio[] = [];
        const standbyReadyAt = new Map<ResolvedCandidateAudio, number>();
        const abandonedPendingStartUrls = new Set<string>();
        let pendingStartStandbyBackfillUsed = false;
        let pendingStartStandbyBackfillHook: (() => void) | undefined;
        let onStandbyReady: (() => void) | undefined;
        const findPendingStandbyBackfillIndex = (currentService: string): number => {
          for (let i = nextIdx; i < fallbackList.length; i++) {
            const queued = fallbackList[i]!;
            const queuedKey = queued.key.replace(/#verified$/, '');
            if (
              queued.isOfficial ||
              queued.key.endsWith('#verified') ||
              Boolean((queued as any).__forceServerProbe) ||
              ['custom', 'lxMusic', 'qq-bound'].includes(queuedKey) ||
              this.cooling(queued.key)
            ) {
              continue;
            }
            const queuedService = this.service(queued.key);
            if (
              queuedService !== currentService &&
              !attemptedFallbackServices.has(queuedService) &&
              !isServiceRunning(queuedService)
            ) {
              return i;
            }
          }
          return -1;
        };
        const enqueueStandbyVerified = (cand: ResolvedCandidateAudio) => {
          standbyReadyAt.set(cand, this.nowFn());
          standbyVerifiedQueue.push(cand);
          onStandbyReady?.();
        };

        // Only abandon a slow pending start when another distinct URL already passed
        // verification and the device confirms that playback hasn't started.
        const awaitPendingStartWithStandby = async (
          cand: ResolvedCandidateAudio,
          controller: AbortController,
          play: Promise<void>,
          initialPositionSec: number,
          startedLoadAt: number
        ): Promise<boolean> => {
          void play.catch(() => {});
          if (
            !opts.canReplacePendingStart ||
            initialPositionSec > 0 ||
            captureCurrentPosition() > 0 ||
            opts.preserveSourceOrder
          ) {
            await play;
            return true;
          }
          const deadline = startedLoadAt + PENDING_START_TAKEOVER_DELAY_MS;
          const earlyDeadline = startedLoadAt + EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS;
          const currentSource = sourceStarts.get(cand);
          // A verified replacement may itself stall. Only use candidates that are
          // already in the race; do not start another backfill or early retry.
          const replacingStandby = switchingInProgress;
          const usableStandby = (other: ResolvedCandidateAudio) =>
            other.url !== cand.url &&
            !abandonedPendingStartUrls.has(other.url) &&
            (!sourceStarts.get(other)?.earlyPrefetch || opts.isExhaustedPrefetchStillValid?.() !== false);
          const canUseEarlyOfficialTakeover = Boolean(
            !replacingStandby &&
            opts.allowEarlyOfficialPendingTakeover &&
            !retry &&
            !forceRefresh &&
            !opts.preserveSourceOrder &&
            initialPositionSec <= 0 &&
            preservedPosSec <= 0 &&
            !earlyOfficialPendingTakeoverUsed &&
            currentSource?.key === 'pyncmd' &&
            !currentSource.skipHealthObserve &&
            !currentSource.earlyPrefetch &&
            !cand.fromOfficial
          );
          const isQualifyingEarlyOfficialStandby = (other: ResolvedCandidateAudio): boolean => {
            if (
              other.fromOfficial !== true ||
              other.temporaryDowngrade ||
              other.url === cand.url ||
              abandonedPendingStartUrls.has(other.url) ||
              sourceStarts.get(other)?.skipHealthObserve
            ) {
              return false;
            }
            const readyAt = standbyReadyAt.get(other);
            if (readyAt === undefined) return false;
            const readyDelay = readyAt - startedLoadAt;
            return readyDelay >= 0 && readyDelay <= EARLY_OFFICIAL_PENDING_READY_WINDOW_MS;
          };
          const currentKey = currentSource?.key || '';
          const currentService = currentKey ? this.service(currentKey) : '';
          const canSchedulePendingStandbyBackfill = Boolean(
            !replacingStandby &&
            !pendingStartStandbyBackfillUsed &&
            !retry &&
            !forceRefresh &&
            !opts.preserveSourceOrder &&
            initialPositionSec <= 0 &&
            preservedPosSec <= 0 &&
            currentSource &&
            !currentSource.earlyPrefetch &&
            !currentSource.skipHealthObserve &&
            !['custom', 'lxMusic', 'qq-bound'].includes(currentKey) &&
            !currentKey.endsWith('#verified')
          );
          let generalTimer: ReturnType<typeof setTimeout> | undefined;
          let earlyTimer: ReturnType<typeof setTimeout> | undefined;
          let backfillTimer: ReturnType<typeof setTimeout> | undefined;
          let backfillDeadlineReached = false;
          let tookOverViaEarlyOfficial = false;
          const cancelTimers = () => {
            clearTimeout(generalTimer);
            clearTimeout(earlyTimer);
            clearTimeout(backfillTimer);
            generalTimer = undefined;
            earlyTimer = undefined;
            backfillTimer = undefined;
          };
          const clearBackfillHook = () => {
            if (pendingStartStandbyBackfillHook === tryTriggerPendingStandbyBackfill) {
              pendingStartStandbyBackfillHook = undefined;
            }
          };
          const tryTriggerPendingStandbyBackfill = () => {
            if (
              !backfillDeadlineReached ||
              pendingStartStandbyBackfillUsed ||
              settled ||
              masterAbort.signal.aborted ||
              controller.signal.aborted ||
              !optimisticVerifiedAndFinishing ||
              optimisticFailed ||
              switchingInProgress ||
              earlyPrefetchActive ||
              prefetchLookupInFlight ||
              standbyVerifiedQueue.length > 0 ||
              inFlight >= PLAYBACK_MAX_CONCURRENT_SOURCES ||
              resolvingWorkers.size > 0 ||
              captureCurrentPosition() > 0 ||
              !opts.canReplacePendingStart?.(cand.url)
            ) {
              return;
            }
            const liveRemainingBudgetMs = Math.max(0, startedAt + budgetMs - this.nowFn());
            if (liveRemainingBudgetMs < MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS) {
              return;
            }
            let backfillIdx = findPendingStandbyBackfillIndex(currentService);
            // Only fill an otherwise idle slot. A stalled decoder may not report
            // a failure until after the entire source-selection budget expires.
            if (backfillIdx < nextIdx) {
              backfillIdx = currentSource?.queueStandardStandby?.() ?? -1;
            }
            if (backfillIdx < nextIdx) {
              return;
            }
            if (backfillIdx > nextIdx) {
              fallbackList.splice(nextIdx, 0, ...fallbackList.splice(backfillIdx, 1));
            }
            pendingStartStandbyBackfillUsed = true;
            clearBackfillHook();
            pumpWorkers(true);
          };
          const onControllerAbort = () => {
            cancelTimers();
            clearBackfillHook();
            onStandbyReady = undefined;
          };
          controller.signal.addEventListener('abort', onControllerAbort, { once: true });
          if (canSchedulePendingStandbyBackfill) {
            pendingStartStandbyBackfillHook = tryTriggerPendingStandbyBackfill;
            backfillTimer = setTimeout(() => {
              backfillTimer = undefined;
              backfillDeadlineReached = true;
              tryTriggerPendingStandbyBackfill();
            }, Math.max(0, deadline - this.nowFn()));
            (backfillTimer as any).unref?.();
          }
          const standby = new Promise<false>((resolve) => {
            onStandbyReady = () => {
              if (controller.signal.aborted) return;
              if (!generalTimer && standbyVerifiedQueue.some(usableStandby)) {
                clearTimeout(backfillTimer);
                backfillTimer = undefined;
                clearBackfillHook();
                generalTimer = setTimeout(() => {
                  if (
                    settled ||
                    masterAbort.signal.aborted ||
                    controller.signal.aborted ||
                    (replacingStandby && !recoveryIsCurrent()) ||
                    captureCurrentPosition() > 0 ||
                    !opts.canReplacePendingStart?.(cand.url)
                  ) {
                    return;
                  }
                  const index = standbyVerifiedQueue.findIndex(usableStandby);
                  if (index < 0) return;
                  if (index > 0) standbyVerifiedQueue.unshift(...standbyVerifiedQueue.splice(index, 1));
                  resolve(false);
                }, Math.max(0, deadline - this.nowFn()));
                (generalTimer as any).unref?.();
              }
              if (
                canUseEarlyOfficialTakeover &&
                !earlyTimer &&
                standbyVerifiedQueue.some(isQualifyingEarlyOfficialStandby)
              ) {
                earlyTimer = setTimeout(() => {
                  if (
                    settled ||
                    masterAbort.signal.aborted ||
                    controller.signal.aborted ||
                    captureCurrentPosition() > 0 ||
                    !opts.canReplacePendingStart?.(cand.url)
                  ) {
                    return;
                  }
                  const earlyIdx = standbyVerifiedQueue.findIndex(isQualifyingEarlyOfficialStandby);
                  if (earlyIdx < 0) return;
                  const target = standbyVerifiedQueue[earlyIdx];
                  if (earlyIdx > 0) {
                    standbyVerifiedQueue.unshift(...standbyVerifiedQueue.splice(earlyIdx, 1));
                  }
                  const targetSource = sourceStarts.get(target);
                  if (targetSource) {
                    targetSource.earlyOfficialPendingTakeoverTarget = true;
                  }
                  tookOverViaEarlyOfficial = true;
                  resolve(false);
                }, Math.max(0, earlyDeadline - this.nowFn()));
                (earlyTimer as any).unref?.();
              }
            };
            onStandbyReady();
          });
          try {
            const ready = await Promise.race([play.then(() => true), standby]);
            if (!ready) {
              this.pendingStartTakeovers += 1;
              if (tookOverViaEarlyOfficial) {
                earlyOfficialPendingTakeoverUsed = true;
                this.earlyOfficialPendingTakeovers += 1;
              }
              abandonedPendingStartUrls.add(cand.url);
              controller.abort();
              opts.onPhase?.('switching');
            }
            return ready;
          } finally {
            cancelTimers();
            clearBackfillHook();
            controller.signal.removeEventListener('abort', onControllerAbort);
            onStandbyReady = undefined;
          }
        };

        const startOfficial = async (cand: ResolvedCandidateAudio, controller: AbortController) => {
          const position = captureCurrentPosition();
          const startedLoadAt = this.nowFn();
          const play = startCandidate({ ...cand, verified: true }, position, controller.signal);
          return awaitPendingStartWithStandby(cand, controller, play, position, startedLoadAt);
        };

        const abortOtherWorkers = (keepCtrl?: AbortController) => {
          for (const ctrl of activeWorkerControllers) {
            if (ctrl !== keepCtrl && !ctrl.signal.aborted) {
              ctrl.abort();
            }
          }
        };

        const finishWithWinner = (
          winner: ResolvedCandidateAudio,
          keepCtrl?: AbortController,
          didSwitch = false,
          didSkipProbe = false
        ) => {
          if (settled || masterAbort.signal.aborted || opts.externalSignal?.aborted) return;
          settled = true;
          clearEarlyPrefetchTimer();
          const source = sourceStarts.get(winner);
          if (source) {
            if (source.postNeutralWindow) {
              this.postNeutralGdWindowWins += 1;
            }
            if (source.soleRotatingTailExtended) {
              this.soleRotatingTailExtensionWins += 1;
            }
            if (source.earlyPrefetch) {
              this.earlyPrefetchWins += 1;
            }
            if (source.earlyOfficialPendingTakeoverTarget) {
              this.earlyOfficialPendingTakeoverWins += 1;
            }
            if (!source.skipHealthObserve) {
              this.observe(source.key, true, this.nowFn() - source.at, startEpoch);
            }
          }
          abortOtherWorkers(keepCtrl);
          const finalWinner: ResolvedCandidateAudio = {
            ...winner,
            verified: true,
            fallbackFrom:
              !winner.fromOfficial && officialAttemptedAndFailed ? 'official' : winner.fallbackFrom
          };
          if (finalWinner.fromOfficial) {
            if (this.cacheEpoch === startEpoch) this.recordOfficialSuccess();
          }
          if (!finalWinner.temporaryDowngrade) {
            this.setCachedVerifiedUrl(opts.cacheKey, finalWinner, VERIFIED_PLAYBACK_URL_TTL_MS, false, startEpoch);
          }
          const playingState: CoordinatorUiState = {
            status: 'playing',
            message: '',
            buffering: false,
            playLoading: false
          };
          emitState(playingState);
          resolveRace({
            outcome: 'playing',
            winner: finalWinner,
            winnerProviderKey: source?.key,
            fromCache: false,
            skippedProbe: didSkipProbe,
            switchedAfterFailure: didSwitch || switchedDuringCachedTakeover,
            preservedPositionSec: preservedPosSec,
            elapsedMs: this.nowFn() - startedAt,
            maxObservedConcurrency,
            uiState: playingState
          });
        };

        let transientProvider: SourceProviderDescriptor | undefined;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        const finishAllFailed = () => {
          if (settled) return;
          if (retryTimer && !masterAbort.signal.aborted) return;
          // No URL was produced. Spend only the unused part of this race on
          // one failed provider, after all normal candidates and prefetches.
          if (transientProvider && !timing.transportRetried && !retry && !forceRefresh &&
              !requestTimedOut && !optimisticClaimed && !anyNormalCandidateProduced &&
              !opts.preserveSourceOrder && !timing.autoplayBlocked && !attemptState.earlyOfficialRetryStarted &&
              !inFlight && !switchingInProgress && !standbyVerifiedQueue.length &&
              nextIdx >= fallbackList.length && !delivered.size && !captureCurrentPosition() &&
              !attemptState.rotatedKeys.size && !masterAbort.signal.aborted &&
              startedAt + budgetMs - this.nowFn() >= 1200 && transportContextValid()) {
            const provider = transientProvider;
            timing.transportRetried = true;
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (settled) return;
              if (!transportContextValid()) { onExternalAbort(); return; }
              if (startedAt + budgetMs - this.nowFn() < 350) {
                requestTimedOut = true;
                finishAllFailed();
                return;
              }
              forceRefresh = true;
              fallbackList.push(provider);
              pumpWorkers();
            }, 300);
            emitPhase('retrying');
            return;
          }
          clearTimeout(retryTimer);
          settled = true;
          clearEarlyPrefetchTimer();
          if (budgetTimedOut && !externallyCancelled) {
            const now = this.nowFn();
            for (const info of resolvingWorkers.values()) {
              const elapsed = now - info.at;
              if (elapsed < BUDGET_STALL_RECORD_MS) continue;
              attemptState.timedOutKeys.add(info.key);
              attemptState.timedOutServices.add(info.service);
              if (info.isOfficial && !retry) {
                attemptState.officialResolveTimedOut = true;
              }
              if (!info.isOfficial && elapsed >= BUDGET_STALL_GLOBAL_FAULT_MS) {
                this.observe(info.key, false, elapsed, startEpoch);
              }
            }
          }
          if (requestTimedOut && !masterAbort.signal.aborted) budgetTimedOut = true;
          abortOtherWorkers();
          resolveRace(makeTerminalResult());
        };

        const onMasterAborted = () => {
          clearEarlyPrefetchTimer();
          finishAllFailed();
        };
        if (masterAbort.signal.aborted) {
          finishAllFailed();
          return;
        }
        masterAbort.signal.addEventListener('abort', onMasterAborted, { once: true });

        const tryConsumeStandbyVerified = async () => {
          if (settled || !optimisticFailed || switchingInProgress) return;
          switchingInProgress = true;
          try {
            while (!settled && standbyVerifiedQueue.length > 0 && !masterAbort.signal.aborted) {
              const nextCand = standbyVerifiedQueue.shift()!;
              if (abandonedPendingStartUrls.has(nextCand.url)) {
                continue;
              }
              if (
                sourceStarts.get(nextCand)?.earlyPrefetch &&
                opts.isExhaustedPrefetchStillValid?.() === false
              ) {
                continue;
              }
              const seekSec = captureCurrentPosition();
              const switchCtrl = new AbortController();
              activeWorkerControllers.add(switchCtrl);
              try {
                const startedLoadAt = this.nowFn();
                const play = startCandidate(nextCand, seekSec, switchCtrl.signal);
                const ready = await awaitPendingStartWithStandby(
                  nextCand, switchCtrl, play, seekSec, startedLoadAt
                );
                activeWorkerControllers.delete(switchCtrl);
                if (!ready) {
                  switchedAfterFailure = true;
                  continue;
                }
                if (!settled && !masterAbort.signal.aborted) {
                  finishWithWinner(nextCand, undefined, switchedAfterFailure);
                  return;
                }
              } catch {
                activeWorkerControllers.delete(switchCtrl);
                switchedAfterFailure = true;
                captureCurrentPosition();
              }
            }
          } finally {
            switchingInProgress = false;
            if (!settled) {
              if (nextIdx < fallbackList.length) {
                pumpWorkers();
              } else if (inFlight === 0 && standbyVerifiedQueue.length === 0) {
                if (!earlyPrefetchActive) {
                  tryExhaustedPrefetchFallbackOrFinish();
                }
              }
            }
          }
        };

        const runningCounts = new Map<string, number>();
        const isServiceRunning = (svc: string) => (runningCounts.get(svc) ?? 0) > 0;
        const incRunning = (svc: string) => runningCounts.set(svc, (runningCounts.get(svc) ?? 0) + 1);
        const decRunning = (svc: string) => {
          const next = (runningCounts.get(svc) ?? 0) - 1;
          if (next <= 0) runningCounts.delete(svc);
          else runningCounts.set(svc, next);
        };
        const officialService = opts.officialProvider ? this.service(opts.officialProvider.key) : null;
        const canScheduleEarlyOfficialRetry = (): boolean => {
          if (
            !opts.allowEarlyOfficialRetry ||
            retry ||
            !opts.officialProvider ||
            !officialService ||
            opts.preserveSourceOrder ||
            budgetMs < EARLY_OFFICIAL_RETRY_MIN_BUDGET_MS ||
            attemptState.earlyOfficialRetryStarted ||
            !attemptState.officialResolveTimedOut ||
            !officialFirstAttemptExited ||
            isServiceRunning(officialService) ||
            attemptedFallbackServices.size < EARLY_OFFICIAL_RETRY_MIN_INDEPENDENT_FALLBACKS ||
            optimisticClaimed ||
            optimisticVerifiedAndFinishing ||
            optimisticFailed ||
            standbyVerifiedQueue.length > 0 ||
            Boolean(starting) ||
            delivered.size > 0 ||
            settled ||
            masterAbort.signal.aborted ||
            opts.externalSignal?.aborted ||
            !canRetryOnline?.()
          ) {
            return false;
          }
          const now = this.nowFn();
          const elapsedMs = now - startedAt;
          const remainingMs = startedAt + budgetMs - now;
          return (
            elapsedMs >= EARLY_OFFICIAL_RETRY_MIN_ELAPSED_MS &&
            remainingMs >= EARLY_OFFICIAL_RETRY_MIN_REMAINING_MS
          );
        };
        const isNormalPyncmdProvider = (provider: SourceProviderDescriptor): boolean =>
          !provider.isOfficial && !provider.key.endsWith('#verified') && provider.key === 'pyncmd';
        const hasQueuedNormalPyncmd = (): boolean => {
          for (let i = nextIdx; i < fallbackList.length; i += 1) {
            if (isNormalPyncmdProvider(fallbackList[i]!)) {
              return true;
            }
          }
          return false;
        };
        const hasAttemptedIndependentFallback = (): boolean => {
          for (const svc of attemptedFallbackServices) {
            if (svc !== 'gdstudio' && !['custom', 'lxMusic', 'qq-bound'].includes(svc)) {
              return true;
            }
          }
          return false;
        };
        const isEarlyPrefetchBaseEligible = (): boolean =>
          !(
            !opts.consumeExhaustedPrefetchFallback ||
            earlyPrefetchAttempted ||
            exhaustedPrefetchAttempted ||
            prefetchLookupInFlight ||
            retry ||
            forceRefresh ||
            opts.preserveSourceOrder ||
            (opts.initialPositionSec ?? 0) > 0 ||
            preservedPosSec > 0 ||
            settled ||
            masterAbort.signal.aborted ||
            externallyCancelled ||
            budgetTimedOut ||
            !opts.officialProvider ||
            !officialFirstAttemptExited ||
            anyNormalCandidateProduced ||
            optimisticClaimed ||
            optimisticVerifiedAndFinishing ||
            optimisticFailed ||
            delivered.size > 0 ||
            standbyVerifiedQueue.length > 0 ||
            switchingInProgress ||
            (inFlight === 0 && nextIdx >= fallbackList.length)
          );
        const resolveEarlyPrefetchTargetDelayMs = (): number | null => {
          if (!isEarlyPrefetchBaseEligible()) {
            return null;
          }
          // Mutually exclusive early-lookup branches:
          // 1) R106: normal pyncmd already started and exited -> check at 1.8s.
          // 2) R118: normal pyncmd is configured/enabled, still queued and unstarted,
          //    and at least one independent fallback has been attempted -> check at 3.5s.
          if (pyncmdNormallyAttempted) {
            if (!pyncmdFirstAttemptExited || settled) {
              return null;
            }
            return EARLY_PREFETCH_LOOKUP_DELAY_MS;
          }
          if (hasAttemptedIndependentFallback() && hasQueuedNormalPyncmd()) {
            return EARLY_QUEUED_PYNCMD_PREFETCH_LOOKUP_DELAY_MS;
          }
          return null;
        };
        const canRunEarlyPrefetchCheck = (): boolean => {
          const targetDelayMs = resolveEarlyPrefetchTargetDelayMs();
          if (targetDelayMs === null) {
            return false;
          }
          const now = this.nowFn();
          const delayMs = Math.max(0, targetDelayMs - (now - startedAt));
          const remainingAtCheck = Math.max(0, startedAt + budgetMs - (now + delayMs));
          return (
            remainingAtCheck >=
            EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS + MIN_REMAINING_BUDGET_FOR_EXHAUSTED_PREFETCH_MS
          );
        };

        const runEarlyPrefetchCheck = () => {
          const targetDelayMs = resolveEarlyPrefetchTargetDelayMs();
          if (
            targetDelayMs === null ||
            this.nowFn() - startedAt < targetDelayMs ||
            !canRunEarlyPrefetchCheck() ||
            opts.isExhaustedPrefetchStillValid?.() === false
          ) {
            return;
          }
          earlyPrefetchAttempted = true;
          earlyPrefetchActive = true;
          prefetchLookupInFlight = true;
          this.earlyPrefetchChecks += 1;
          const lookupAt = this.nowFn();
          const lookupCtrl = new AbortController();
          activeWorkerControllers.add(lookupCtrl);
          let lookupTimer: ReturnType<typeof setTimeout> | undefined;
          let onLookupAbort: (() => void) | undefined;
          const clearLookupTimer = () => {
            if (lookupTimer !== undefined) {
              clearTimeout(lookupTimer);
              lookupTimer = undefined;
            }
          };
          const abortRace = new Promise<null>((resolve) => {
            onLookupAbort = () => {
              clearLookupTimer();
              resolve(null);
            };
            lookupCtrl.signal.addEventListener('abort', onLookupAbort, { once: true });
          });
          lookupTimer = setTimeout(() => {
            lookupTimer = undefined;
            if (!lookupCtrl.signal.aborted) {
              lookupCtrl.abort();
            }
          }, EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS);

          void (async () => {
            try {
              const lookupWork = Promise.resolve()
                .then(() =>
                  opts.consumeExhaustedPrefetchFallback!({
                    signal: lookupCtrl.signal,
                    timeoutMs: EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS
                  })
                )
                .catch(() => null);
              void lookupWork.catch(() => {});
              const rawCand = await Promise.race([lookupWork, abortRace]);
              clearLookupTimer();
              prefetchLookupInFlight = false;
              if (
                settled ||
                masterAbort.signal.aborted ||
                lookupCtrl.signal.aborted ||
                opts.isExhaustedPrefetchStillValid?.() === false ||
                !rawCand?.url ||
                !rawCand.url.startsWith('http') ||
                rawCand.verified !== true ||
                String(rawCand.platform || rawCand.source || '').trim().toLowerCase() !== 'pyncmd'
              ) {
                return;
              }
              if (
                isSuspiciousTrialAudioUrl(rawCand.url) ||
                isRestrictedAudioPreview(rawCand, expectedDurationMs)
              ) {
                return;
              }
              earlyPrefetchHitConsumed = true;
              this.earlyPrefetchHits += 1;
              const cand: ResolvedCandidateAudio = {
                ...rawCand,
                source: 'pyncmd',
                platform: 'pyncmd',
                fromOfficial: false
              };
              sourceStarts.set(cand, {
                key: 'pyncmd',
                at: lookupAt,
                skipHealthObserve: true,
                earlyPrefetch: true
              });

              // Strictly single-player arbitration with racing normal providers.
              if (!optimisticClaimed) {
                optimisticClaimed = true;
                const initialSeekSec = captureCurrentPosition();
                const startAttemptAt = this.nowFn();
                let playErrorOccurred = false;
                const probeAbort = new AbortController();
                const forwardAbort = () => probeAbort.abort();
                lookupCtrl.signal.addEventListener('abort', forwardAbort, { once: true });
                const playPromise = Promise.resolve()
                  .then(() => startCandidate(cand, initialSeekSec, lookupCtrl.signal))
                  .catch((err) => {
                    playErrorOccurred = true;
                    probeAbort.abort();
                    throw err;
                  });
                void playPromise.catch(() => {});
                const probePassed = await opts
                  .probeUrl(cand.url, {
                    expectedDurationMs,
                    bitrateBps: cand.br,
                    timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                    signal: probeAbort.signal
                  })
                  .catch(() => false);
                lookupCtrl.signal.removeEventListener('abort', forwardAbort);
                if (
                  settled ||
                  masterAbort.signal.aborted ||
                  lookupCtrl.signal.aborted ||
                  opts.isExhaustedPrefetchStillValid?.() === false
                ) {
                  if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                  if (!settled && !masterAbort.signal.aborted) {
                    optimisticFailed = true;
                    switchedAfterFailure = true;
                  }
                  return;
                }
                if (!probePassed || playErrorOccurred) {
                  if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                  captureCurrentPosition();
                  optimisticFailed = true;
                  switchedAfterFailure = true;
                  return;
                }
                optimisticVerifiedAndFinishing = true;
                try {
                  const ready = await awaitPendingStartWithStandby(
                    cand,
                    lookupCtrl,
                    playPromise,
                    initialSeekSec,
                    startAttemptAt
                  );
                  if (
                    !ready ||
                    settled ||
                    masterAbort.signal.aborted ||
                    lookupCtrl.signal.aborted ||
                    opts.isExhaustedPrefetchStillValid?.() === false
                  ) {
                    if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                    optimisticVerifiedAndFinishing = false;
                    if (!settled && !masterAbort.signal.aborted) {
                      optimisticFailed = true;
                      switchedAfterFailure = true;
                    }
                    return;
                  }
                  finishWithWinner(cand, lookupCtrl, false, false);
                } catch {
                  optimisticVerifiedAndFinishing = false;
                  captureCurrentPosition();
                  optimisticFailed = true;
                  switchedAfterFailure = true;
                }
                return;
              }

              const probePassed = await opts
                .probeUrl(cand.url, {
                  expectedDurationMs,
                  bitrateBps: cand.br,
                  timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                  signal: lookupCtrl.signal
                })
                .catch(() => false);
              if (
                !probePassed ||
                settled ||
                masterAbort.signal.aborted ||
                lookupCtrl.signal.aborted ||
                opts.isExhaustedPrefetchStillValid?.() === false
              ) {
                return;
              }
              enqueueStandbyVerified(cand);
              if (optimisticFailed) {
                await tryConsumeStandbyVerified();
              }
            } finally {
              if (onLookupAbort) {
                lookupCtrl.signal.removeEventListener('abort', onLookupAbort);
              }
              clearLookupTimer();
              activeWorkerControllers.delete(lookupCtrl);
              earlyPrefetchActive = false;
              prefetchLookupInFlight = false;
              if (!settled && !masterAbort.signal.aborted && !switchingInProgress) {
                if (optimisticFailed && standbyVerifiedQueue.length > 0) {
                  void tryConsumeStandbyVerified();
                } else if (nextIdx < fallbackList.length) {
                  pumpWorkers();
                } else if (inFlight === 0 && standbyVerifiedQueue.length === 0) {
                  finishAllFailed();
                }
              }
            }
          })();
        };

        const maybeScheduleEarlyPrefetch = () => {
          const targetDelayMs = resolveEarlyPrefetchTargetDelayMs();
          if (targetDelayMs === null) {
            return;
          }
          if (earlyPrefetchTimer !== undefined) {
            if (earlyPrefetchTimerTargetMs !== null && targetDelayMs < earlyPrefetchTimerTargetMs) {
              clearEarlyPrefetchTimer();
            } else {
              return;
            }
          }
          if (!canRunEarlyPrefetchCheck()) {
            return;
          }
          const delayMs = Math.max(0, targetDelayMs - (this.nowFn() - startedAt));
          if (delayMs === 0) {
            runEarlyPrefetchCheck();
          } else {
            earlyPrefetchTimerTargetMs = targetDelayMs;
            earlyPrefetchTimer = setTimeout(() => {
              earlyPrefetchTimer = undefined;
              earlyPrefetchTimerTargetMs = null;
              if (canRunEarlyPrefetchCheck()) {
                runEarlyPrefetchCheck();
              }
            }, delayMs);
          }
        };

        const tryExhaustedPrefetchFallbackOrFinish = () => {
          clearEarlyPrefetchTimer();
          const liveRemainingMs = Math.max(0, startedAt + budgetMs - this.nowFn());
          if (
            !opts.consumeExhaustedPrefetchFallback ||
            exhaustedPrefetchAttempted ||
            earlyPrefetchActive ||
            earlyPrefetchHitConsumed ||
            prefetchLookupInFlight ||
            retry ||
            forceRefresh ||
            opts.preserveSourceOrder ||
            settled ||
            masterAbort.signal.aborted ||
            externallyCancelled ||
            budgetTimedOut ||
            !pyncmdNormallyAttempted ||
            anyNormalCandidateProduced ||
            optimisticClaimed ||
            optimisticFailed ||
            delivered.size > 0 ||
            opts.isExhaustedPrefetchStillValid?.() === false ||
            liveRemainingMs <
              EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS + MIN_REMAINING_BUDGET_FOR_EXHAUSTED_PREFETCH_MS
          ) {
            finishAllFailed();
            return;
          }
          exhaustedPrefetchAttempted = true;
          prefetchLookupInFlight = true;
          this.exhaustedPrefetchChecks += 1;
          const lookupAt = this.nowFn();
          const lookupCtrl = new AbortController();
          activeWorkerControllers.add(lookupCtrl);
          let lookupTimer: ReturnType<typeof setTimeout> | undefined;
          let onLookupAbort: (() => void) | undefined;
          const clearLookupTimer = () => {
            if (lookupTimer !== undefined) {
              clearTimeout(lookupTimer);
              lookupTimer = undefined;
            }
          };
          const abortRace = new Promise<null>((resolve) => {
            onLookupAbort = () => {
              clearLookupTimer();
              resolve(null);
            };
            lookupCtrl.signal.addEventListener('abort', onLookupAbort, { once: true });
          });
          lookupTimer = setTimeout(() => {
            lookupTimer = undefined;
            if (!lookupCtrl.signal.aborted) {
              lookupCtrl.abort();
            }
          }, EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS);

          void (async () => {
            try {
              const lookupWork = Promise.resolve()
                .then(() =>
                  opts.consumeExhaustedPrefetchFallback!({
                    signal: lookupCtrl.signal,
                    timeoutMs: EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS
                  })
                )
                .catch(() => null);
              void lookupWork.catch(() => {});
              const rawCand = await Promise.race([lookupWork, abortRace]);
              clearLookupTimer();
              if (
                settled ||
                masterAbort.signal.aborted ||
                lookupCtrl.signal.aborted ||
                opts.isExhaustedPrefetchStillValid?.() === false ||
                !rawCand?.url ||
                !rawCand.url.startsWith('http') ||
                rawCand.verified !== true ||
                String(rawCand.platform || rawCand.source || '').trim().toLowerCase() !== 'pyncmd'
              ) {
                finishAllFailed();
                return;
              }
              if (
                isSuspiciousTrialAudioUrl(rawCand.url) ||
                isRestrictedAudioPreview(rawCand, expectedDurationMs)
              ) {
                finishAllFailed();
                return;
              }
              this.exhaustedPrefetchHits += 1;
              optimisticClaimed = true;
              const cand: ResolvedCandidateAudio = {
                ...rawCand,
                source: 'pyncmd',
                platform: 'pyncmd',
                fromOfficial: false
              };
              sourceStarts.set(cand, { key: 'pyncmd', at: lookupAt, skipHealthObserve: true });
              const initialSeekSec = captureCurrentPosition();
              const startAttemptAt = this.nowFn();
              let playErrorOccurred = false;
              const probeAbort = new AbortController();
              const forwardAbort = () => probeAbort.abort();
              lookupCtrl.signal.addEventListener('abort', forwardAbort, { once: true });
              const playPromise = Promise.resolve()
                .then(() => startCandidate(cand, initialSeekSec, lookupCtrl.signal))
                .catch((err) => {
                  playErrorOccurred = true;
                  probeAbort.abort();
                  throw err;
                });
              void playPromise.catch(() => {});
              const probePassed = await opts
                .probeUrl(cand.url, {
                  expectedDurationMs,
                  bitrateBps: cand.br,
                  timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                  signal: probeAbort.signal
                })
                .catch(() => false);
              lookupCtrl.signal.removeEventListener('abort', forwardAbort);
              if (
                settled ||
                masterAbort.signal.aborted ||
                lookupCtrl.signal.aborted ||
                opts.isExhaustedPrefetchStillValid?.() === false
              ) {
                if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                finishAllFailed();
                return;
              }
              if (!probePassed || playErrorOccurred) {
                if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                finishAllFailed();
                return;
              }
              optimisticVerifiedAndFinishing = true;
              const ready = await awaitPendingStartWithStandby(
                cand,
                lookupCtrl,
                playPromise,
                initialSeekSec,
                startAttemptAt
              );
              if (
                !ready ||
                settled ||
                masterAbort.signal.aborted ||
                lookupCtrl.signal.aborted ||
                opts.isExhaustedPrefetchStillValid?.() === false
              ) {
                if (!lookupCtrl.signal.aborted) lookupCtrl.abort();
                finishAllFailed();
                return;
              }
              this.exhaustedPrefetchWins += 1;
              finishWithWinner(cand, lookupCtrl, false, false);
            } catch {
              finishAllFailed();
            } finally {
              if (onLookupAbort) {
                lookupCtrl.signal.removeEventListener('abort', onLookupAbort);
              }
              clearLookupTimer();
              activeWorkerControllers.delete(lookupCtrl);
              prefetchLookupInFlight = false;
            }
          })();
        };

        let standardQueued = false;
        const pumpWorkers = (allowSinglePendingStandbyBackfill = false) => {
          if (settled || masterAbort.signal.aborted) return;
          let backfillDispatched = false;

          while (
            !settled &&
            (!optimisticVerifiedAndFinishing || (allowSinglePendingStandbyBackfill && !backfillDispatched)) &&
            !masterAbort.signal.aborted &&
            inFlight < PLAYBACK_MAX_CONCURRENT_SOURCES &&
            (nextIdx < fallbackList.length || inFlight > 0)
          ) {
            const isPendingStandbyBackfill = Boolean(
              allowSinglePendingStandbyBackfill && optimisticVerifiedAndFinishing
            );
            const hasQueuedFallback = nextIdx < fallbackList.length;
            const isEarlyOfficialRetry = !isPendingStandbyBackfill && canScheduleEarlyOfficialRetry();
            let provider: SourceProviderDescriptor;
            if (isPendingStandbyBackfill) {
              if (!hasQueuedFallback) break;
              backfillDispatched = true;
              provider = fallbackList[nextIdx++]!;
            } else if (isEarlyOfficialRetry) {
              attemptState.earlyOfficialRetryStarted = true;
              provider = opts.officialProvider!;
            } else if (!hasQueuedFallback) {
              break;
            } else {
              // Keep both slots independent whenever there is another eligible service.
              if (!opts.preserveSourceOrder && isServiceRunning('gdstudio') &&
                  this.service(fallbackList[nextIdx]!.key) === 'gdstudio') {
                const other = fallbackList.findIndex((p, i) => i > nextIdx &&
                  !['gdstudio', 'custom', 'lxMusic', 'qq-bound'].includes(this.service(p.key)));
                if (other > nextIdx) fallbackList.splice(nextIdx, 0, ...fallbackList.splice(other, 1));
              }
              // Defer queued normal pyncmd while an already-hit early pyncmd prefetch is actively
              // probing/starting so we never launch a duplicate remote pyncmd request; if the hit
              // fails probe/start, earlyPrefetchActive clears and finally pumps queued fallback.
              if (
                !opts.preserveSourceOrder &&
                earlyPrefetchActive &&
                earlyPrefetchHitConsumed &&
                isNormalPyncmdProvider(fallbackList[nextIdx]!)
              ) {
                const other = fallbackList.findIndex(
                  (p, i) => i > nextIdx && !isNormalPyncmdProvider(p)
                );
                if (other > nextIdx) {
                  fallbackList.splice(nextIdx, 0, ...fallbackList.splice(other, 1));
                } else {
                  break;
                }
              }
              if (
                !opts.preserveSourceOrder &&
                retry &&
                isServiceRunning('gdstudio') &&
                this.service(fallbackList[nextIdx]!.key) === 'gdstudio'
              ) {
                // 重试阶段不双压同一个 GD 服务；等待当前在途 GD 请求结束后再顺延下一个。
                break;
              }
              provider = fallbackList[nextIdx++]!;
            }
            const service = this.service(provider.key);
            if (!provider.isOfficial && !provider.key.endsWith('#verified')) {
              attemptedFallbackServices.add(service);
            }
            if (isNormalPyncmdProvider(provider)) {
              pyncmdNormallyAttempted = true;
              clearEarlyPrefetchTimer();
            }
            incRunning(service);
            const inherited = probeHandoff?.provider === provider ? probeHandoff : undefined;
            if (inherited) {
              probeHandoff = undefined;
              switchedAfterFailure = true;
            } else if (probeHandoff && inFlight + 1 >= PLAYBACK_MAX_CONCURRENT_SOURCES) {
              // Both slots belong to higher-priority providers. Never run a hidden third check.
              probeHandoff.controller.abort();
              probeHandoff = undefined;
            }
            // The decoder can fail before the probe settles. Cancelling that probe
            // must not cancel the worker's normal error path (which wakes a rival).
            const workerCtrl = new AbortController();
            if (inherited) {
              workerCtrl.signal.addEventListener('abort', () => inherited.controller.abort(), { once: true });
            }
            activeWorkerControllers.add(workerCtrl);
            inFlight++;
            if (inFlight > maxObservedConcurrency) {
              maxObservedConcurrency = inFlight;
            }

            void (async () => {
              const at = this.nowFn();
              const key = provider.key.replace(/#verified$/, '');
              // Keep one full-length fallback request while the other slot rotates.
              // Never shorten a manual choice, a retry, or the only remaining source.
              const patient = !isPendingStandbyBackfill && !provider.isOfficial && !patientAssigned;
              if (patient) {
                patientAssigned = true;
                patientActive = true;
                patientService = service;
              }
              const fullTimeout = Math.min(budgetMs, budgetMs >= 10000 ? 8000 : 6500);
              const baseRotateMs = budgetMs >= 12000 ? 4000 : 2500;
              const remainingBudgetMs = Math.max(0, startedAt + budgetMs - at);
              const baseRotateEligible =
                !isPendingStandbyBackfill &&
                !patient &&
                !retry &&
                !isEarlyOfficialRetry &&
                !opts.preserveSourceOrder &&
                nextIdx < fallbackList.length &&
                !['custom', 'lxMusic', 'qq-bound'].includes(key) &&
                !provider.key.endsWith('#verified');
              const postOptimisticFailureRotate = Boolean(
                baseRotateEligible &&
                optimisticClaimed &&
                optimisticFailed &&
                !forceRefresh &&
                !provider.isOfficial &&
                !(provider as any).__forceServerProbe &&
                !settled &&
                !optimisticVerifiedAndFinishing &&
                !starting &&
                !switchingInProgress &&
                standbyVerifiedQueue.length === 0 &&
                hasOtherLongIndependentResolving(service) &&
                hasQueuedIndependentFallback(service) &&
                remainingBudgetMs >= baseRotateMs + MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS
              );
              const rotate = (baseRotateEligible && !optimisticClaimed) || postOptimisticFailureRotate;
              const grantIndependentShortGrace =
                rotate &&
                !provider.isOfficial &&
                !independentShortGraceUsed &&
                patientActive &&
                patientService === 'gdstudio' &&
                service !== 'gdstudio' &&
                baseRotateMs < 3200 &&
                remainingBudgetMs >=
                  baseRotateMs + INDEPENDENT_SHORT_SLOT_GRACE_MS + MIN_REMAINING_BUDGET_AFTER_GRACE_MS;
              if (grantIndependentShortGrace) {
                independentShortGraceUsed = true;
              }
              const hasOtherIndependentResolving = Array.from(resolvingWorkers.values()).some(
                (w) =>
                  !w.isOfficial &&
                  w.service !== 'gdstudio' &&
                  w.service !== service &&
                  !['custom', 'lxMusic', 'qq-bound'].includes(w.key)
              );
              const isPostNeutralTargetSource = key === 'migu' || key === 'kuwo';
              const grantPostNeutralGdWindow =
                Boolean(opts.allowPostNeutralGdWindow) &&
                rotate &&
                !postOptimisticFailureRotate &&
                !forceRefresh &&
                !provider.isOfficial &&
                patientNeutralSkippedGd &&
                !patientActive &&
                !independentShortGraceUsed &&
                !postNeutralGdWindowUsed &&
                isPostNeutralTargetSource &&
                hasOtherIndependentResolving &&
                baseRotateMs < 3200 &&
                remainingBudgetMs >=
                  POST_NEUTRAL_GD_INDEPENDENT_WINDOW_MS + MIN_REMAINING_BUDGET_AFTER_GRACE_MS;
              if (grantPostNeutralGdWindow) {
                postNeutralGdWindowUsed = true;
                this.postNeutralGdWindowGrants += 1;
              }
              const rotateTimeoutMs = grantIndependentShortGrace
                ? baseRotateMs + INDEPENDENT_SHORT_SLOT_GRACE_MS
                : grantPostNeutralGdWindow
                  ? POST_NEUTRAL_GD_INDEPENDENT_WINDOW_MS
                  : baseRotateMs;
              const timeoutMs = rotate
                ? Math.min(fullTimeout, rotateTimeoutMs)
                : isEarlyOfficialRetry || isPendingStandbyBackfill
                  ? Math.max(1, Math.min(fullTimeout, remainingBudgetMs))
                  : fullTimeout;
              const canUseSoleRotatingTailExtension =
                Boolean(opts.allowSoleRotatingTailExtension) &&
                rotate &&
                !postOptimisticFailureRotate &&
                !forceRefresh &&
                !provider.isOfficial &&
                !grantIndependentShortGrace &&
                !grantPostNeutralGdWindow &&
                !soleRotatingTailExtensionUsed &&
                !(provider as any).__forceServerProbe &&
                (key === 'migu' || key === 'kuwo') &&
                baseRotateMs < 3200 &&
                remainingBudgetMs >=
                  timeoutMs + SOLE_ROTATING_TAIL_EXTENSION_MS + MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS;
              const resolveTimeoutMs = postOptimisticFailureRotate
                ? fullTimeout
                : canUseSoleRotatingTailExtension
                  ? Math.min(fullTimeout, timeoutMs + SOLE_ROTATING_TAIL_EXTENSION_MS)
                  : timeoutMs;
              let soleRotatingTailExtended = false;
              let tailTimer: ReturnType<typeof setTimeout> | undefined;
              let rotated = false;
              let replacedByPendingStandby = false;
              let resolveTimedOut = false;
              let cancelledByError = false;
              let serviceError = false;
              let candidate: ResolvedCandidateAudio | undefined;
              let neutralSkipped = false;
              const useSkipProbe = !timing.transportRetried && !optimisticClaimed && !(provider as any).__forceServerProbe;
              const queueStandardRecovery = (failed: ResolvedCandidateAudio, error?: unknown) => {
                if (timing.transportRetried) return;
                const recover = provider.recoverStandard;
                if (!recover || !provider.isOfficial || retry || standardQueued || opts.preserveSourceOrder ||
                    failed.temporaryDowngrade || failed.strategy === 'official-standard' ||
                    failed.level === 'standard' || settled || workerCtrl.signal.aborted ||
                    masterAbort.signal.aborted || startEpoch !== this.cacheEpoch ||
                    timing.autoplayBlocked || isCancelError(error)) return;
                standardQueued = true;
                // Use a regular worker slot. Don't outlive the selection or extend the race.
                return fallbackList.push({
                  key: provider.key, isOfficial: true,
                  resolve: ({ signal, timeoutMs }) => {
                    const left = Math.min(timeoutMs ?? budgetMs, startedAt + budgetMs - this.nowFn());
                    return signal.aborted || left < 350 || startEpoch !== this.cacheEpoch
                      ? Promise.resolve(null)
                      : recover(failed.url, signal, left);
                  }
                }) - 1;
              };
              const enqueueServerVerifiedRetry = () => {
                if (
                  isPendingStandbyBackfill ||
                  !useSkipProbe ||
                  provider.isOfficial ||
                  retriedServerProbeKeys.has(provider.key)
                ) {
                  return;
                }
                retriedServerProbeKeys.add(provider.key);
                const retryProvider: SourceProviderDescriptor = {
                  key: `${provider.key}#verified`,
                  isOfficial: false,
                  resolve: ctx =>
                    provider.resolve({
                      ...ctx,
                      skipProbe: false,
                      forceRefresh: true,
                      allowHardRejectExtension: false,
                      allowAutoPrefetchReuse: false,
                      allowKugouAutoStdFallback: false
                    })
                };
                (retryProvider as any).__forceServerProbe = true;
                fallbackList.push(retryProvider);
              };
              const abortForRotation = () => {
                if (settled || masterAbort.signal.aborted || workerCtrl.signal.aborted) return;
                rotated = requestTimedOut = true;
                if (!retry && !isEarlyOfficialRetry && provider.isOfficial) {
                  attemptState.officialResolveTimedOut = true;
                }
                timing.rotations++;
                workerCtrl.abort();
              };
              let timer: ReturnType<typeof setTimeout> | undefined;
              const clearRotateTimers = () => {
                if (timer !== undefined) {
                  clearTimeout(timer);
                  timer = undefined;
                }
                if (tailTimer !== undefined) {
                  clearTimeout(tailTimer);
                  tailTimer = undefined;
                }
              };
              workerCtrl.signal.addEventListener('abort', clearRotateTimers, { once: true });
              try {
                // Release the slot only after the cancelled resolver has actually stopped.
                timer = rotate && timeoutMs < fullTimeout ? setTimeout(() => {
                  timer = undefined;
                  if (settled || masterAbort.signal.aborted || workerCtrl.signal.aborted) return;
                  const liveRemainingBudgetMs = Math.max(0, startedAt + budgetMs - this.nowFn());
                  if (postOptimisticFailureRotate) {
                    if (
                      optimisticVerifiedAndFinishing ||
                      Boolean(starting) ||
                      switchingInProgress ||
                      standbyVerifiedQueue.length > 0 ||
                      !hasOtherLongIndependentResolving(service) ||
                      !hasQueuedIndependentFallback(service) ||
                      liveRemainingBudgetMs < MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS
                    ) {
                      return;
                    }
                    abortForRotation();
                    return;
                  }
                  if (
                    canUseSoleRotatingTailExtension &&
                    !soleRotatingTailExtensionUsed &&
                    nextIdx >= fallbackList.length &&
                    inFlight === 1 &&
                    resolvingWorkers.size === 1 &&
                    resolvingWorkers.has(workerCtrl) &&
                    !optimisticClaimed &&
                    !optimisticVerifiedAndFinishing &&
                    standbyVerifiedQueue.length === 0 &&
                    !switchingInProgress &&
                    !canScheduleEarlyOfficialRetry() &&
                    liveRemainingBudgetMs >=
                      SOLE_ROTATING_TAIL_EXTENSION_MS + MIN_REMAINING_BUDGET_AFTER_SOLE_TAIL_MS
                  ) {
                    soleRotatingTailExtensionUsed = true;
                    soleRotatingTailExtended = true;
                    this.soleRotatingTailExtensions += 1;
                    tailTimer = setTimeout(() => {
                      tailTimer = undefined;
                      abortForRotation();
                    }, SOLE_ROTATING_TAIL_EXTENSION_MS);
                    return;
                  }
                  abortForRotation();
                }, timeoutMs) : undefined;
                const allowHardRejectExtension = Boolean(
                  opts.allowHardRejectExtension &&
                  !isPendingStandbyBackfill &&
                  !retry &&
                  !isEarlyOfficialRetry &&
                  !forceRefresh &&
                  !opts.preserveSourceOrder &&
                  !(provider as any).__forceServerProbe
                );
                const allowAutoPrefetchReuse = Boolean(
                  !isPendingStandbyBackfill &&
                  !retry &&
                  !isEarlyOfficialRetry &&
                  !forceRefresh &&
                  !opts.preserveSourceOrder &&
                  !(provider as any).__forceServerProbe
                );
                const allowKugouAutoStdFallback = Boolean(
                  !isPendingStandbyBackfill &&
                  !retry &&
                  !isEarlyOfficialRetry &&
                  !forceRefresh &&
                  !opts.preserveSourceOrder &&
                  !(provider as any).__forceServerProbe
                );
                const useOfficialTimeoutDowngrade = Boolean(
                  provider.isOfficial &&
                  opts.officialTimeoutRetryDowngradeQuality &&
                  attemptState.officialResolveTimedOut &&
                  (isEarlyOfficialRetry || retry)
                );
                let rawCand;
                resolvingWorkers.set(workerCtrl, {
                  key,
                  service,
                  at,
                  isOfficial: Boolean(provider.isOfficial),
                  longSlot: !rotate
                });
                try {
                  rawCand = inherited?.candidate ?? await provider.resolve({
                    signal: workerCtrl.signal,
                    skipProbe: useSkipProbe,
                    forceRefresh: forceRefresh || isEarlyOfficialRetry,
                    timeoutMs: timing.transportRetried ? Math.min(2200, remainingBudgetMs, resolveTimeoutMs) : resolveTimeoutMs,
                    markNeutralSkip: () => {
                      neutralSkipped = true;
                    },
                    ...(allowAutoPrefetchReuse ? { allowAutoPrefetchReuse: true } : {}),
                    ...(allowKugouAutoStdFallback ? { allowKugouAutoStdFallback: true } : {}),
                    ...(allowHardRejectExtension ? { allowHardRejectExtension: true } : {}),
                    ...(useOfficialTimeoutDowngrade
                      ? { temporaryDowngrade: true, downgradeQuality: opts.officialTimeoutRetryDowngradeQuality! }
                      : {})
                  });
                } catch (error) {
                  if (timing.transportRetried && !masterAbort.signal.aborted && !workerCtrl.signal.aborted) {
                    if (!transportContextValid()) onExternalAbort();
                    else if (isTransientResolveFailure(error)) requestTimedOut = true;
                  }
                  if (opts.canRetryTransientResolve && !settled && !workerCtrl.signal.aborted &&
                      !masterAbort.signal.aborted && !isPendingStandbyBackfill && !inherited &&
                      !retry && !timing.transportRetried && !isEarlyOfficialRetry &&
                      !provider.key.endsWith('#verified') && !['custom', 'lxMusic'].includes(provider.key) &&
                      isTransientResolveFailure(error)) {
                    if (!transientProvider || provider.isOfficial || (provider.key === 'qq-bound' && !transientProvider.isOfficial)) {
                      transientProvider = provider;
                    }
                  }
                  if (
                    isResolveTimeoutError(
                      error,
                      settled || masterAbort.signal.aborted || workerCtrl.signal.aborted
                    )
                  ) {
                    resolveTimedOut = true;
                    requestTimedOut = true;
                    if (!retry && provider.isOfficial) {
                      attemptState.officialResolveTimedOut = true;
                    }
                  }
                  throw error;
                } finally {
                  resolvingWorkers.delete(workerCtrl);
                  workerCtrl.signal.removeEventListener('abort', clearRotateTimers);
                  clearRotateTimers();
                }

                if (timing.transportRetried && !settled && !transportContextValid()) onExternalAbort();
                if (rawCand?.url) {
                  anyNormalCandidateProduced = true;
                  clearEarlyPrefetchTimer();
                }
                if (
                  settled ||
                  workerCtrl.signal.aborted ||
                  masterAbort.signal.aborted ||
                  !rawCand?.url
                ) {
                  if (provider.isOfficial && !workerCtrl.signal.aborted && !masterAbort.signal.aborted) {
                    officialAttemptedAndFailed = true;
                  }
                  return;
                }
                if (
                  isSuspiciousTrialAudioUrl(rawCand.url) ||
                  isRestrictedAudioPreview(rawCand, expectedDurationMs)
                ) {
                  if (provider.isOfficial) {
                    officialAttemptedAndFailed = true;
                  }
                  enqueueServerVerifiedRetry();
                  return;
                }

                const cand: ResolvedCandidateAudio = {
                  ...rawCand,
                  source: rawCand.source || provider.key,
                  fromOfficial: Boolean(provider.isOfficial || rawCand.fromOfficial),
                  ...(useOfficialTimeoutDowngrade
                    ? {
                        temporaryDowngrade: true,
                        effectiveQuality:
                          rawCand.effectiveQuality || opts.officialTimeoutRetryDowngradeQuality!,
                        ...(rawCand.requestedQuality
                          ? { requestedQuality: rawCand.requestedQuality }
                          : {})
                      }
                    : {})
                };
                candidate = cand;
                delivered.add(key);
                sourceStarts.set(cand, {
                  key,
                  at: inherited?.startedAt ?? at,
                  queueStandardStandby: provider.recoverStandard ? () => queueStandardRecovery(cand) : undefined,
                  postNeutralWindow: grantPostNeutralGdWindow,
                  soleRotatingTailExtended
                });
                // A standard replacement for an unavailable quality must pass the probe before
                // playback, even if recent official links were stable. Do not hold the other slot.
                const isOfficialStandard = cand.strategy === 'official-standard';
                const canSkipOfficialProbe =
                  !inherited &&
                  !isOfficialStandard &&
                  Boolean(cand.fromOfficial && this.isOfficialSourceStable());
                let officialStandardProbed = false;
                if (isOfficialStandard) {
                  officialStandardProbed = await opts.probeUrl(cand.url, {
                    expectedDurationMs,
                    bitrateBps: cand.br,
                    timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                    signal: workerCtrl.signal
                  }).catch(() => false);
                  if (settled || masterAbort.signal.aborted || workerCtrl.signal.aborted) return;
                  if (!officialStandardProbed) {
                    officialAttemptedAndFailed = true;
                    return;
                  }
                }

                // Already verified or stable official candidate.
                if ((canSkipOfficialProbe || officialStandardProbed) && !optimisticClaimed) {
                  optimisticClaimed = true;
                  optimisticVerifiedAndFinishing = true;
                  try {
                    if (!await startOfficial(cand, workerCtrl)) {
                      replacedByPendingStandby = true;
                      optimisticVerifiedAndFinishing = false;
                      officialAttemptedAndFailed = optimisticFailed = switchedAfterFailure = true;
                      return;
                    }
                    if (!settled && !masterAbort.signal.aborted && !workerCtrl.signal.aborted) {
                      finishWithWinner(cand, workerCtrl, false, canSkipOfficialProbe);
                      return;
                    }
                  } catch (error) {
                    if (settled || masterAbort.signal.aborted || workerCtrl.signal.aborted) {
                      return;
                    }
                    queueStandardRecovery(cand, error);
                    if (this.cacheEpoch === startEpoch) this.recordOfficialFailure();
                    officialAttemptedAndFailed = true;
                    optimisticVerifiedAndFinishing = false;
                    captureCurrentPosition();
                    optimisticFailed = true;
                    switchedAfterFailure = true;
                  }
                  return;
                }

                // First candidate resolved: Play immediately ("先放") + Probe in background ("再验")
                if (!optimisticClaimed) {
                  optimisticClaimed = true;

                  const initialSeekSec = captureCurrentPosition();
                  const startAttemptAt = this.nowFn();
                  let playErrorOccurred = false;
                  const probeAbort = inherited?.controller ?? new AbortController();
                  const forwardAbort = () => probeAbort.abort();
                  if (!inherited) workerCtrl.signal.addEventListener('abort', forwardAbort, { once: true });

                  const playPromise = Promise.resolve()
                    .then(() => startCandidate(cand, initialSeekSec, workerCtrl.signal))
                    .catch((err) => {
                      playErrorOccurred = true;
                      probeAbort.abort();
                      throw err;
                    });

                  // 播放失败可能早于探测结束，立刻接住拒绝，下面仍等待原 Promise 判断是否切源。
                  void playPromise.catch(() => {});
                  const probePromise = inherited?.result ?? opts
                    .probeUrl(cand.url, {
                      expectedDurationMs,
                      bitrateBps: cand.br,
                      timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                      signal: probeAbort.signal
                    })
                    .catch(() => false);

                  const probePassed = await probePromise;
                  workerCtrl.signal.removeEventListener('abort', forwardAbort);

                  if (settled || masterAbort.signal.aborted || workerCtrl.signal.aborted) {
                    return;
                  }

                  if (inherited && !recoveryIsCurrent()) {
                    onExternalAbort();
                    return;
                  }
                  if (probePassed && !playErrorOccurred) {
                    // 保留并行中的备用源直到播放器实际就绪，避免首选链接通过探测却解码失败。
                    optimisticVerifiedAndFinishing = true;
                    try {
                      const ready = await awaitPendingStartWithStandby(
                        cand,
                        workerCtrl,
                        playPromise,
                        initialSeekSec,
                        startAttemptAt
                      );
                      if (!ready) {
                        replacedByPendingStandby = true;
                        optimisticVerifiedAndFinishing = false;
                        optimisticFailed = true;
                        switchedAfterFailure = true;
                        return;
                      }
                      if (inherited && !recoveryIsCurrent()) {
                        onExternalAbort();
                        return;
                      }
                      if (!settled && !masterAbort.signal.aborted && !workerCtrl.signal.aborted) {
                        finishWithWinner(cand, workerCtrl, Boolean(inherited));
                        return;
                      }
                    } catch (error) {
                      // Player failed after probe passed -> switch to standby/remaining sources!
                      optimisticVerifiedAndFinishing = false;
                      queueStandardRecovery(cand, error);
                      enqueueServerVerifiedRetry();
                      captureCurrentPosition();
                      optimisticFailed = true;
                      switchedAfterFailure = true;
                    }
                  } else {
                    // Verification failed (e.g. 404, non-audio, short trial, or 1.8s probe timeout)
                    queueStandardRecovery(cand);
                    enqueueServerVerifiedRetry();
                    captureCurrentPosition();
                    if (!workerCtrl.signal.aborted) {
                      workerCtrl.abort();
                    }
                    optimisticFailed = true;
                    switchedAfterFailure = true;
                  }
                  return;
                }

                // Non-first candidate: verify with 1-byte Range probe before switching (skip probe if official stable or server already verified)
                const alreadyVerified =
                  officialStandardProbed ||
                  (!isPendingStandbyBackfill && (canSkipOfficialProbe || (!useSkipProbe && cand.verified)));
                const probePassed = inherited
                  ? await inherited.result
                  : alreadyVerified || await opts
                      .probeUrl(cand.url, {
                        expectedDurationMs,
                        bitrateBps: cand.br,
                        timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                        signal: workerCtrl.signal
                      })
                      .catch(() => false);

                if (!probePassed) {
                  queueStandardRecovery(cand);
                  enqueueServerVerifiedRetry();
                  return;
                }
                if (settled || workerCtrl.signal.aborted || masterAbort.signal.aborted) {
                  return;
                }

                enqueueStandbyVerified(cand);
                if (optimisticFailed) {
                  await tryConsumeStandbyVerified();
                }
              } catch (error) {
                cancelledByError = isCancelError(error);
                serviceError =
                  !cancelledByError &&
                  !workerCtrl.signal.aborted &&
                  !masterAbort.signal.aborted &&
                  (resolveTimedOut || isServiceFaultError(error));
              } finally {
                if (patient) {
                  patientActive = false;
                  if (
                    patientService === 'gdstudio' &&
                    neutralSkipped &&
                    !candidate &&
                    !workerCtrl.signal.aborted &&
                    !masterAbort.signal.aborted
                  ) {
                    patientNeutralSkippedGd = true;
                  }
                }
                if (
                  !settled &&
                  !masterAbort.signal.aborted &&
                  !cancelledByError &&
                  !neutralSkipped &&
                  !rotated &&
                  !replacedByPendingStandby &&
                  (!candidate || !standbyVerifiedQueue.includes(candidate)) &&
                  (!workerCtrl.signal.aborted || optimisticFailed)
                ) {
                  opts.onProviderFailure?.(key);
                }
                if (provider.isOfficial && !retry && !isEarlyOfficialRetry) {
                  officialFirstAttemptExited = true;
                }
                if (!provider.isOfficial && !retry && !provider.key.endsWith('#verified') && key === 'pyncmd') {
                  pyncmdFirstAttemptExited = true;
                }
                decRunning(service);
                if (!settled && !masterAbort.signal.aborted && !cancelledByError) {
                  if (rotated) {
                    // 纯短槽轮换只记录本曲轮换标记，不计全局故障或服务冷却。
                    attemptState.rotatedKeys.add(key);
                    if (!optimisticClaimed && (nextIdx < fallbackList.length || inFlight > 1)) {
                      opts.onPhase?.('switching');
                    }
                  } else if (serviceError) {
                    attemptState.timedOutKeys.add(key);
                    attemptState.timedOutServices.add(service);
                    this.observe(key, false, this.nowFn() - at, startEpoch);
                    if (!optimisticClaimed && (nextIdx < fallbackList.length || inFlight > 1)) {
                      opts.onPhase?.('switching');
                    }
                  }
                }
                activeWorkerControllers.delete(workerCtrl);
                inFlight--;
                if (!settled && !masterAbort.signal.aborted) {
                  if (optimisticFailed && standbyVerifiedQueue.length > 0) {
                    void tryConsumeStandbyVerified();
                  } else if (
                    standbyVerifiedQueue.length === 0 &&
                    (nextIdx < fallbackList.length || inFlight > 0)
                  ) {
                    pumpWorkers();
                    maybeScheduleEarlyPrefetch();
                    if (optimisticVerifiedAndFinishing && !settled && !masterAbort.signal.aborted) {
                      pendingStartStandbyBackfillHook?.();
                    }
                  } else if (inFlight === 0 && standbyVerifiedQueue.length === 0 && !switchingInProgress) {
                    if (!earlyPrefetchActive) {
                      tryExhaustedPrefetchFallbackOrFinish();
                    }
                  }
                }
              }
            })();
          }

          if (
            !settled &&
            inFlight === 0 &&
            nextIdx >= fallbackList.length &&
            standbyVerifiedQueue.length === 0 &&
            !switchingInProgress
          ) {
            if (!earlyPrefetchActive) {
              tryExhaustedPrefetchFallbackOrFinish();
            }
          }
        };

        pumpWorkers();
      });
    };

    try {
      const outcome = await Promise.race([runMainFlow(), budgetTimeoutPromise]);
      return outcome === '__BUDGET_TIMEOUT__' ? makeTerminalResult() : outcome;
    } finally {
      probeHandoff?.controller.abort();
      cleanupMaster();
    }
  }
}

export const playbackSourceCoordinator = new PlaybackSourceCoordinator();
