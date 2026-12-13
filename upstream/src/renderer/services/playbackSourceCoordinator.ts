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

export const PLAYBACK_PROBE_TIMEOUT_MS = 1800;
export const PLAYBACK_MAX_CONCURRENT_SOURCES = 2;
export const VERIFIED_PLAYBACK_URL_TTL_MS = 4 * 60 * 1000;
export const TOTAL_PLAYBACK_BUDGET_MS = 8000;
// 原生播放要等解码器就绪才完成。只给已选中的音频留出缓冲时间，找源本身仍限时 8 秒。
export const NATIVE_STARTUP_WINDOW_MS = 10_000;
export const OFFICIAL_STABILITY_COOLDOWN_MS = 3 * 60 * 1000;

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
}

export interface SourceProviderDescriptor {
  key: string;
  isOfficial?: boolean;
  resolve: (ctx: {
    signal: AbortSignal;
    skipProbe: boolean;
  }) => Promise<ResolvedCandidateAudio | null>;
}

export interface ProbeAudioOptions {
  expectedDurationMs?: number;
  bitrateBps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ProbeAudioFn = (url: string, options?: ProbeAudioOptions) => Promise<boolean>;

export interface CoordinatorUiState {
  status: 'idle' | 'loading' | 'playing' | 'no-source' | 'timeout' | 'cancelled';
  message: string;
  actionLabel?: string;
  buffering: boolean;
  playLoading: boolean;
}

export interface PlayWithCoordinatorOptions {
  cacheKey: string;
  expectedDurationMs?: number;
  initialPositionSec?: number;
  budgetMs?: number;
  startupWindowMs?: number;
  canRetryColdStart?: () => boolean;
  forceRefresh?: boolean;
  externalSignal?: AbortSignal;
  officialProvider?: SourceProviderDescriptor | null;
  fallbackProviders: SourceProviderDescriptor[];
  probeUrl: ProbeAudioFn;
  startPlayer: (
    candidate: ResolvedCandidateAudio,
    seekTimeSec: number,
    signal: AbortSignal
  ) => Promise<void>;
  stopPlayer?: () => void;
  getPlayerPositionSec?: () => number;
  onStateChange?: (state: CoordinatorUiState) => void;
}

export interface PlayWithCoordinatorResult {
  outcome: 'playing' | 'no-source' | 'timeout' | 'cancelled';
  winner?: ResolvedCandidateAudio;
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
}

export class PlaybackSourceCoordinator {
  private readonly nowFn: () => number;
  private readonly verifiedCache = new Map<string, VerifiedCacheRecord>();
  private officialUnstableUntilMs = 0;
  private coldStartPending = true;

  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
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

  public setCachedVerifiedUrl(
    cacheKey: string,
    candidate: ResolvedCandidateAudio,
    ttlMs = VERIFIED_PLAYBACK_URL_TTL_MS
  ): void {
    if (!cacheKey || !candidate?.url) return;
    if (this.verifiedCache.size >= MAX_VERIFIED_CACHE_ENTRIES && !this.verifiedCache.has(cacheKey)) {
      const oldest = this.verifiedCache.keys().next().value;
      if (oldest !== undefined) {
        this.verifiedCache.delete(oldest);
      }
    }
    this.verifiedCache.delete(cacheKey);
    this.verifiedCache.set(cacheKey, {
      candidate: { ...candidate, verified: true },
      expiresAt: this.nowFn() + Math.max(1000, ttlMs)
    });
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
    if (!this.coldStartPending || !opts.canRetryColdStart || opts.externalSignal?.aborted) {
      return this.playAttempt(opts);
    }
    // 仅原生端首次在线请求超时可重试一次，切歌、暂停或离线时不再启动播放器。
    this.coldStartPending = false;
    const first = await this.playAttempt({
      ...opts,
      onStateChange: state => {
        if (state.status !== 'timeout') opts.onStateChange?.(state);
      }
    });
    if (first.outcome !== 'timeout') return first;
    if (opts.externalSignal?.aborted || !opts.canRetryColdStart()) {
      if (!opts.externalSignal?.aborted) opts.onStateChange?.(first.uiState);
      return first;
    }
    const retry = await this.playAttempt({
      ...opts,
      initialPositionSec: first.preservedPositionSec,
      forceRefresh: true
    });
    return { ...retry, elapsedMs: first.elapsedMs + retry.elapsedMs };
  }

  private async playAttempt(opts: PlayWithCoordinatorOptions): Promise<PlayWithCoordinatorResult> {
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
    const emitState = (next: CoordinatorUiState) => {
      uiState = next;
      opts.onStateChange?.(next);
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
    let starting: { deadline: number; signal: AbortSignal } | undefined;
    const startCandidate: PlayWithCoordinatorOptions['startPlayer'] = async (candidate, position, signal) => {
      const attempt = { deadline: Math.min(this.nowFn() + startupWindow, hardDeadline), signal };
      starting = attempt;
      try {
        await opts.startPlayer(candidate, position, signal);
      } finally {
        if (starting === attempt) starting = undefined;
      }
    };

    const expireBudget = () => {
      if (masterAbort.signal.aborted) return;
      budgetTimedOut = true;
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
        masterAbort.abort();
      }
      resolveBudgetTimeout();
    };
    opts.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const cleanupMaster = () => {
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

    const runMainFlow = async (): Promise<PlayWithCoordinatorResult> => {
      // 1. Short-TTL Verified URL Cache Hit (instant < 5ms open)
      if (!opts.forceRefresh) {
        const cached = this.getCachedVerifiedUrl(opts.cacheKey);
        if (cached) {
          try {
            await startCandidate(cached, captureCurrentPosition(), masterAbort.signal);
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
            this.invalidateCache(opts.cacheKey);
            if (masterAbort.signal.aborted) {
              return makeTerminalResult();
            }
          }
        }
      }

      // 2. Deconflict back-to-back GDStudio sources (pyncmd + gdmusic) so max-2 race hits independent upstreams first
      const fallbackList: SourceProviderDescriptor[] = [...opts.fallbackProviders];
      for (let i = 0; i + 2 < fallbackList.length; i++) {
        if (
          fallbackList[i]?.key === 'pyncmd' &&
          fallbackList[i + 1]?.key === 'gdmusic' &&
          fallbackList[i + 2]?.key !== 'gdmusic' &&
          fallbackList[i + 2]?.key !== 'pyncmd'
        ) {
          const nextIndependent = fallbackList[i + 2]!;
          fallbackList[i + 2] = fallbackList[i + 1]!;
          fallbackList[i + 1] = nextIndependent;
          break;
        }
      }

      let officialAttemptedAndFailed = false;
      if (opts.officialProvider) {
        fallbackList.unshift(opts.officialProvider);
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
        let inFlight = 0;
        let optimisticClaimed = false;
        let optimisticVerifiedAndFinishing = false;
        let optimisticFailed = false;
        let switchedAfterFailure = false;
        let switchingInProgress = false;
        const retriedServerProbeKeys = new Set<string>();

        const activeWorkerControllers = new Set<AbortController>();
        const standbyVerifiedQueue: ResolvedCandidateAudio[] = [];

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
          if (settled) return;
          settled = true;
          abortOtherWorkers(keepCtrl);
          const finalWinner: ResolvedCandidateAudio = {
            ...winner,
            verified: true,
            fallbackFrom:
              !winner.fromOfficial && officialAttemptedAndFailed ? 'official' : winner.fallbackFrom
          };
          if (finalWinner.fromOfficial) {
            this.recordOfficialSuccess();
          }
          this.setCachedVerifiedUrl(opts.cacheKey, finalWinner);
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
            fromCache: false,
            skippedProbe: didSkipProbe,
            switchedAfterFailure: didSwitch,
            preservedPositionSec: preservedPosSec,
            elapsedMs: this.nowFn() - startedAt,
            maxObservedConcurrency,
            uiState: playingState
          });
        };

        const finishAllFailed = () => {
          if (settled) return;
          settled = true;
          abortOtherWorkers();
          resolveRace(makeTerminalResult());
        };

        const onMasterAborted = () => {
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
              const seekSec = captureCurrentPosition();
              const switchCtrl = new AbortController();
              activeWorkerControllers.add(switchCtrl);
              try {
                await startCandidate(nextCand, seekSec, switchCtrl.signal);
                activeWorkerControllers.delete(switchCtrl);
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
                finishAllFailed();
              }
            }
          }
        };

        const pumpWorkers = () => {
          if (settled || masterAbort.signal.aborted) return;

          while (
            !settled &&
            !optimisticVerifiedAndFinishing &&
            !masterAbort.signal.aborted &&
            inFlight < PLAYBACK_MAX_CONCURRENT_SOURCES &&
            nextIdx < fallbackList.length
          ) {
            const provider = fallbackList[nextIdx++]!;
            const workerCtrl = new AbortController();
            activeWorkerControllers.add(workerCtrl);
            inFlight++;
            if (inFlight > maxObservedConcurrency) {
              maxObservedConcurrency = inFlight;
            }

            void (async () => {
              let keepAliveForOptimisticPlay = false;
              const useSkipProbe = !optimisticClaimed && !(provider as any).__forceServerProbe;
              const enqueueServerVerifiedRetry = () => {
                if (!useSkipProbe || provider.isOfficial || retriedServerProbeKeys.has(provider.key)) {
                  return;
                }
                retriedServerProbeKeys.add(provider.key);
                const retryProvider: SourceProviderDescriptor = {
                  key: `${provider.key}#verified`,
                  isOfficial: false,
                  resolve: ({ signal }) => provider.resolve({ signal, skipProbe: false })
                };
                (retryProvider as any).__forceServerProbe = true;
                fallbackList.push(retryProvider);
              };
              try {
                const rawCand = await provider.resolve({
                  signal: workerCtrl.signal,
                  skipProbe: useSkipProbe
                });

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
                  fromOfficial: Boolean(provider.isOfficial || rawCand.fromOfficial)
                };
                const canSkipOfficialProbe = Boolean(cand.fromOfficial && this.isOfficialSourceStable());

                // Official stable fast-path inside max-2 race: skip Range verification completely
                if (canSkipOfficialProbe && !optimisticClaimed) {
                  optimisticClaimed = true;
                  keepAliveForOptimisticPlay = true;
                  optimisticVerifiedAndFinishing = true;
                  abortOtherWorkers(workerCtrl);
                  try {
                    await startCandidate(
                      { ...cand, verified: true },
                      captureCurrentPosition(),
                      workerCtrl.signal
                    );
                    if (!settled && !masterAbort.signal.aborted && !workerCtrl.signal.aborted) {
                      finishWithWinner({ ...cand, verified: true }, workerCtrl, false, true);
                      return;
                    }
                  } catch {
                    this.recordOfficialFailure();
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
                  keepAliveForOptimisticPlay = true;

                  const initialSeekSec = captureCurrentPosition();
                  let playErrorOccurred = false;
                  const probeAbort = new AbortController();
                  const forwardAbort = () => probeAbort.abort();
                  workerCtrl.signal.addEventListener('abort', forwardAbort, { once: true });

                  const playPromise = Promise.resolve()
                    .then(() => startCandidate(cand, initialSeekSec, workerCtrl.signal))
                    .catch((err) => {
                      playErrorOccurred = true;
                      probeAbort.abort();
                      throw err;
                    });

                  // 播放失败可能早于探测结束，立刻接住拒绝，下面仍等待原 Promise 判断是否切源。
                  void playPromise.catch(() => {});
                  const probePromise = opts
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

                  if (probePassed && !playErrorOccurred) {
                    // Verification succeeded -> cancel sibling source immediately while finishing buffer!
                    optimisticVerifiedAndFinishing = true;
                    abortOtherWorkers(workerCtrl);
                    try {
                      await playPromise;
                      if (!settled && !masterAbort.signal.aborted && !workerCtrl.signal.aborted) {
                        finishWithWinner(cand, workerCtrl, false);
                        return;
                      }
                    } catch {
                      // Player failed after probe passed -> switch to standby/remaining sources!
                      optimisticVerifiedAndFinishing = false;
                      enqueueServerVerifiedRetry();
                      captureCurrentPosition();
                      optimisticFailed = true;
                      switchedAfterFailure = true;
                    }
                  } else {
                    // Verification failed (e.g. 404, non-audio, short trial, or 1.8s probe timeout)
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
                const probePassed =
                  canSkipOfficialProbe || (!useSkipProbe && cand.verified)
                    ? true
                    : await opts
                        .probeUrl(cand.url, {
                          expectedDurationMs,
                          bitrateBps: cand.br,
                          timeoutMs: PLAYBACK_PROBE_TIMEOUT_MS,
                          signal: workerCtrl.signal
                        })
                        .catch(() => false);

                if (!probePassed) {
                  enqueueServerVerifiedRetry();
                  return;
                }
                if (settled || workerCtrl.signal.aborted || masterAbort.signal.aborted) {
                  return;
                }

                standbyVerifiedQueue.push(cand);
                if (optimisticFailed) {
                  await tryConsumeStandbyVerified();
                }
              } catch {
                // Provider threw or aborted; finally block will advance queue
              } finally {
                activeWorkerControllers.delete(workerCtrl);
                inFlight--;
                if (!settled && !masterAbort.signal.aborted) {
                  if (optimisticFailed && standbyVerifiedQueue.length > 0) {
                    void tryConsumeStandbyVerified();
                  } else if (standbyVerifiedQueue.length === 0 && nextIdx < fallbackList.length) {
                    pumpWorkers();
                  } else if (inFlight === 0 && standbyVerifiedQueue.length === 0 && !switchingInProgress) {
                    finishAllFailed();
                  }
                }
                void keepAliveForOptimisticPlay;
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
            finishAllFailed();
          }
        };

        pumpWorkers();
      });
    };

    try {
      const outcome = await Promise.race([runMainFlow(), budgetTimeoutPromise]);
      if (outcome === '__BUDGET_TIMEOUT__') {
        return makeTerminalResult();
      }
      return outcome;
    } finally {
      cleanupMaster();
    }
  }
}

export const playbackSourceCoordinator = new PlaybackSourceCoordinator();
