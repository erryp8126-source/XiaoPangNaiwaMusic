export const QQ_BOUND_MID_CACHE_TTL_MS = 15 * 60 * 1000;
export const QQ_BOUND_MID_CACHE_MAX_ENTRIES = 128;

const MIN_PROGRESS_ADVANCE_SEC = 0.35;
const MAX_PROGRESS_JUMP_SEC = 5.0;
const MIN_ABSOLUTE_PROGRESS_SEC = 0.5;
const SHORT_PREVIEW_TARGET_MS = 90_000;
const QQ_SONG_MID_RE = /^[A-Za-z0-9]{6,32}$/;

function isValidQqMid(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return QQ_SONG_MID_RE.test(trimmed) && /[A-Za-z]/.test(trimmed);
}

interface QqBoundMidEntry {
  mid: string;
  updatedAt: number;
  generation: number;
}

function isValidIdentityKey(key: string | null | undefined): key is string {
  if (typeof key !== 'string' || !key || key.length > 160) return false;
  if (/https?:\/\/|cookie|token|secret/i.test(key)) return false;
  return /^[a-z0-9._-]+:[^:|]+:r[0-9a-f]{8}$/i.test(key);
}

/**
 * 仅内存、按 QQ 绑定代际严格隔离、有界容量与 TTL 的非 QQ 曲目 -> 已真实起播确认 QQ mid 缓存。
 * 绝不落盘 localStorage、绝不写入 ordinary trackSourcePreferenceStore、绝不缓存播放 URL 或账号凭据。
 * 每次重播仍必须经由 /bind/qq/unblock 重新申请当前登录态播放授权。
 */
export class QqBoundMidSessionCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowFn: () => number;
  private activeGeneration: number | null = null;
  private entries = new Map<string, QqBoundMidEntry>();

  constructor(
    options: {
      ttlMs?: number;
      maxEntries?: number;
      nowFn?: () => number;
    } = {}
  ) {
    this.ttlMs = Math.max(1000, options.ttlMs ?? QQ_BOUND_MID_CACHE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? QQ_BOUND_MID_CACHE_MAX_ENTRIES);
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public syncGeneration(generation: number): void {
    const safeGen = Number.isFinite(generation) ? Math.trunc(generation) : 0;
    if (this.activeGeneration !== null && this.activeGeneration !== safeGen) {
      this.entries.clear();
    }
    this.activeGeneration = safeGen;
  }

  public clear(): void {
    this.entries.clear();
  }

  public size(): number {
    return this.entries.size;
  }

  public get(identity: string | null | undefined, generation: number): string | null {
    this.syncGeneration(generation);
    if (!isValidIdentityKey(identity)) return null;
    const entry = this.entries.get(identity);
    if (!entry) return null;
    const now = this.nowFn();
    if (
      entry.generation !== generation ||
      now - entry.updatedAt >= this.ttlMs ||
      now < entry.updatedAt - 60_000
    ) {
      this.entries.delete(identity);
      return null;
    }
    // LRU touch
    this.entries.delete(identity);
    this.entries.set(identity, entry);
    return entry.mid;
  }

  public recordConfirmedMid(
    identity: string | null | undefined,
    mid: string | null | undefined,
    generation: number
  ): boolean {
    this.syncGeneration(generation);
    if (!isValidIdentityKey(identity) || !isValidQqMid(mid)) return false;
    const cleanMid = mid.trim();
    const now = this.nowFn();
    // Prune expired
    for (const [k, v] of Array.from(this.entries.entries())) {
      if (v.generation !== generation || now - v.updatedAt >= this.ttlMs || now < v.updatedAt - 60_000) {
        this.entries.delete(k);
      }
    }
    this.entries.delete(identity);
    this.entries.set(identity, { mid: cleanMid, updatedAt: now, generation });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return true;
  }
}

export interface QqBoundPlaybackSample {
  sound: unknown;
  url: string;
  trackId: string | number | null | undefined;
  trackSource?: string | null;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  freeTrialInfo?: unknown;
}

export interface QqBoundMidLearnerHandle {
  dispose(): void;
}

function isReliableOnlineDuration(
  durationSec: number,
  expectedDurationMs: number,
  freeTrialInfo?: unknown
): boolean {
  if (freeTrialInfo != null) return false;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return false;
  const actualMs = durationSec * 1000;
  if (expectedDurationMs > 0) {
    if (expectedDurationMs >= SHORT_PREVIEW_TARGET_MS && actualMs * 100 < expectedDurationMs * 55) {
      return false;
    }
    const maxDiffMs = Math.max(10_000, expectedDurationMs * 0.15);
    if (Math.abs(actualMs - expectedDurationMs) > maxDiffMs) {
      return false;
    }
  }
  return true;
}

/**
 * 双采样真实起播进度门控：仅在同实例真实推进播放、时长可靠且绑定代际未变时学习 QQ mid。
 * 绝不从 URL 解析成功直接学习。
 */
export function createQqBoundMidLearner(
  cache: QqBoundMidSessionCache,
  options: {
    identity: string;
    qqMid: string;
    qqBindingGeneration: number;
    targetTrackId: string | number;
    targetTrackSource?: string | null;
    expectedDurationMs: number;
    startUrl: string;
    isStillCurrent: () => boolean;
    hasPlayIntent: () => boolean;
    isStillQqBound: () => boolean;
    getCurrentQqBindingGeneration: () => number;
    sample: () => QqBoundPlaybackSample | null;
    firstDelayMs?: number;
    secondDelayMs?: number;
    scheduleFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
    cancelFn?: (handle: ReturnType<typeof setTimeout>) => void;
  }
): QqBoundMidLearnerHandle {
  if (!isValidIdentityKey(options.identity) || !isValidQqMid(options.qqMid) || !options.startUrl) {
    return { dispose() {} };
  }
  const schedule = options.scheduleFn ?? ((cb, ms) => setTimeout(cb, ms));
  const cancel = options.cancelFn ?? ((h) => clearTimeout(h));
  const firstDelay = options.firstDelayMs ?? 900;
  const secondDelay = options.secondDelayMs ?? 700;
  const expectedId = String(options.targetTrackId ?? '').trim();
  const expectedSource = String(options.targetTrackSource ?? '').trim().toLowerCase();

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstSample: QqBoundPlaybackSample | null = null;

  const stop = () => {
    disposed = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const validSample = (s: QqBoundPlaybackSample | null): s is QqBoundPlaybackSample => {
    if (disposed || !s || !s.sound || !s.playing) return false;
    if (!options.isStillCurrent() || !options.hasPlayIntent()) return false;
    if (!options.isStillQqBound()) return false;
    if (options.getCurrentQqBindingGeneration() !== options.qqBindingGeneration) return false;
    if (String(s.trackId ?? '').trim() !== expectedId) return false;
    const sampleSource = String(s.trackSource ?? '').trim().toLowerCase();
    if (expectedSource && sampleSource && sampleSource !== expectedSource) return false;
    if (s.url !== options.startUrl) return false;
    if (!Number.isFinite(s.positionSec) || s.positionSec < 0) return false;
    return isReliableOnlineDuration(s.durationSec, options.expectedDurationMs, s.freeTrialInfo);
  };

  const onSecondCheck = () => {
    timer = null;
    if (disposed || !firstSample) return;
    const second = options.sample();
    if (!validSample(second) || second.sound !== firstSample.sound) {
      stop();
      return;
    }
    const delta = second.positionSec - firstSample.positionSec;
    if (
      second.positionSec >= MIN_ABSOLUTE_PROGRESS_SEC &&
      delta >= MIN_PROGRESS_ADVANCE_SEC &&
      delta < MAX_PROGRESS_JUMP_SEC
    ) {
      cache.recordConfirmedMid(options.identity, options.qqMid, options.qqBindingGeneration);
    }
    stop();
  };

  const onFirstCheck = () => {
    timer = null;
    if (disposed) return;
    const first = options.sample();
    if (!validSample(first)) {
      stop();
      return;
    }
    firstSample = first;
    timer = schedule(onSecondCheck, secondDelay);
    if (typeof (timer as { unref?: () => void })?.unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  };

  timer = schedule(onFirstCheck, firstDelay);
  if (typeof (timer as { unref?: () => void })?.unref === 'function') {
    (timer as { unref: () => void }).unref();
  }

  return { dispose: stop };
}

export const qqBoundMidSessionCache = new QqBoundMidSessionCache();
