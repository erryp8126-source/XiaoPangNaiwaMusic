/**
 * 匿名播放与音源诊断纯函数模块（零 DOM / 零 Vue / 零敏感数据）
 * - 汇总前端 PlaybackSourceCoordinator 切歌时延统计与优化命中计数
 * - 严格白名单净化 Android 回环接口 `/diagnostics/playback` 返回的冷却与计数摘要
 * - 生成可一键复制的脱敏诊断文本（不含 URL、歌曲 ID、歌名、Cookie、Token 或本机路径）
 */

export const DIAGNOSTIC_SOURCE_KEYS = [
  'pyncmd',
  'gdmusic',
  'kuwo',
  'migu',
  'kugou'
] as const;

export type DiagnosticSourceKey = (typeof DIAGNOSTIC_SOURCE_KEYS)[number];

export const DIAGNOSTIC_SOURCE_LABELS: Record<DiagnosticSourceKey, string> = {
  pyncmd: 'GD 网易',
  gdmusic: 'GD 音乐台',
  kuwo: '酷我',
  migu: '咪咕',
  kugou: '酷狗'
};

export interface CoordinatorTimingEntry {
  outcome: string;
  firstStartMs: number | null;
  elapsedMs: number;
  rotations: number;
  retry: boolean;
  fromCache: boolean;
}

export interface CoordinatorDiagnosticsSource {
  recentTimings: () => CoordinatorTimingEntry[];
  getPendingStartTakeoverCount?: () => number;
  getEarlyOfficialPendingTakeoverCount?: () => number;
  getEarlyOfficialPendingTakeoverWinCount?: () => number;
  getPostNeutralGdWindowGrantCount?: () => number;
  getPostNeutralGdWindowWinCount?: () => number;
  getSoleRotatingTailExtensionCount?: () => number;
  getSoleRotatingTailExtensionWinCount?: () => number;
  getExhaustedPrefetchCheckCount?: () => number;
  getExhaustedPrefetchHitCount?: () => number;
  getExhaustedPrefetchWinCount?: () => number;
  getEarlyPrefetchCheckCount?: () => number;
  getEarlyPrefetchHitCount?: () => number;
  getEarlyPrefetchWinCount?: () => number;
}

export interface CoordinatorCountersSnapshot {
  pendingStartTakeovers: number;
  earlyOfficialPendingTakeovers: number;
  earlyOfficialPendingTakeoverWins: number;
  postNeutralGdWindowGrants: number;
  postNeutralGdWindowWins: number;
  soleRotatingTailExtensions: number;
  soleRotatingTailExtensionWins: number;
  exhaustedPrefetchChecks: number;
  exhaustedPrefetchHits: number;
  exhaustedPrefetchWins: number;
  earlyPrefetchChecks: number;
  earlyPrefetchHits: number;
  earlyPrefetchWins: number;
}

export interface CoordinatorDiagnosticsSnapshot {
  sampleCount: number;
  playingCount: number;
  cacheHitCount: number;
  cacheHitRatePct: number | null;
  retryCount: number;
  totalRotations: number;
  p50StartMs: number | null;
  p90StartMs: number | null;
  avgStartMs: number | null;
  maxStartMs: number | null;
  outcomes: Record<string, number>;
  counters: CoordinatorCountersSnapshot;
}

export interface NativeDiagnosticsCounters {
  kuwoHardRejectExtension: number;
  kuwoCooledTailSearchExpand: number;
  kuwoCooledTailProbe: number;
  kuwoCooledTailWin: number;
  prefetchHandoffHit: number;
  exhaustedPyncmdPublish: number;
  exhaustedPyncmdHit: number;
  prefetchForegroundYield: number;
  kugouPrefetchYieldSkip: number;
}

export interface NativePlaybackDiagnostics {
  sources: Record<DiagnosticSourceKey, { coolingDown: boolean }>;
  sourceOutcomes: Record<string, number>;
  counters: NativeDiagnosticsCounters;
}

export type NativeDiagnosticsFetcher = (
  path: string,
  options: { timeout: number }
) => Promise<unknown>;

const SAFE_OUTCOME_KEY_RE = /^(?:pyncmd|gdmusic|kuwo|migu|kugou)_[a-z0-9_]{1,40}$/;
const SAFE_COORDINATOR_OUTCOME_RE = /^[a-z][a-z0-9_-]{0,24}$/;
const ALLOWED_PLATFORM_TOKENS = new Set(['android', 'ios', 'web', 'desktop', 'electron']);
const SAFE_APP_VERSION_RE = /^v?\d+(?:\.\d+){0,3}(?:-[A-Za-z0-9._-]{1,16})?$/;

function safeNonNegInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function safeMetricMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function safeCallCount(fn?: () => number): number {
  if (typeof fn !== 'function') return 0;
  try {
    return safeNonNegInt(fn());
  } catch {
    return 0;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function collectCoordinatorDiagnosticsSnapshot(
  source: CoordinatorDiagnosticsSource | null | undefined
): CoordinatorDiagnosticsSnapshot {
  const rawTimings =
    source && typeof source.recentTimings === 'function'
      ? (() => {
          try {
            const list = source.recentTimings();
            return Array.isArray(list) ? list : [];
          } catch {
            return [];
          }
        })()
      : [];

  let playingCount = 0;
  let cacheHitCount = 0;
  let retryCount = 0;
  let totalRotations = 0;
  const startLatencies: number[] = [];
  const outcomes: Record<string, number> = {};

  for (const entry of rawTimings) {
    if (!isPlainRecord(entry)) continue;
    const rawOutcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : '';
    const outcome = SAFE_COORDINATOR_OUTCOME_RE.test(rawOutcome) ? rawOutcome : 'other';
    outcomes[outcome] = (outcomes[outcome] || 0) + 1;

    if (outcome === 'playing') playingCount += 1;
    if (entry.fromCache === true) cacheHitCount += 1;
    if (entry.retry === true) retryCount += 1;
    totalRotations += safeNonNegInt(entry.rotations);

    // firstStartMs marks the initial request to the player, before loading or fallback.
    if (outcome === 'playing') {
      const elapsed = safeMetricMs(entry.elapsedMs);
      if (elapsed !== null) startLatencies.push(elapsed);
    }
  }

  let p50StartMs: number | null = null;
  let p90StartMs: number | null = null;
  let avgStartMs: number | null = null;
  let maxStartMs: number | null = null;

  if (startLatencies.length > 0) {
    const sorted = [...startLatencies].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    p50StartMs =
      sorted.length % 2 === 1
        ? sorted[mid]
        : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    p90StartMs = sorted[Math.ceil(sorted.length * 0.9) - 1];
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    avgStartMs = Math.round(sum / sorted.length);
    maxStartMs = sorted[sorted.length - 1];
  }

  const sampleCount = Object.values(outcomes).reduce((acc, n) => acc + n, 0);
  const cacheHitRatePct =
    sampleCount > 0 ? Math.round((cacheHitCount / sampleCount) * 100) : null;

  return {
    sampleCount,
    playingCount,
    cacheHitCount,
    cacheHitRatePct,
    retryCount,
    totalRotations,
    p50StartMs,
    p90StartMs,
    avgStartMs,
    maxStartMs,
    outcomes,
    counters: {
      pendingStartTakeovers: safeCallCount(() => source?.getPendingStartTakeoverCount?.() ?? 0),
      earlyOfficialPendingTakeovers: safeCallCount(
        () => source?.getEarlyOfficialPendingTakeoverCount?.() ?? 0
      ),
      earlyOfficialPendingTakeoverWins: safeCallCount(
        () => source?.getEarlyOfficialPendingTakeoverWinCount?.() ?? 0
      ),
      postNeutralGdWindowGrants: safeCallCount(
        () => source?.getPostNeutralGdWindowGrantCount?.() ?? 0
      ),
      postNeutralGdWindowWins: safeCallCount(() => source?.getPostNeutralGdWindowWinCount?.() ?? 0),
      soleRotatingTailExtensions: safeCallCount(
        () => source?.getSoleRotatingTailExtensionCount?.() ?? 0
      ),
      soleRotatingTailExtensionWins: safeCallCount(
        () => source?.getSoleRotatingTailExtensionWinCount?.() ?? 0
      ),
      exhaustedPrefetchChecks: safeCallCount(() => source?.getExhaustedPrefetchCheckCount?.() ?? 0),
      exhaustedPrefetchHits: safeCallCount(() => source?.getExhaustedPrefetchHitCount?.() ?? 0),
      exhaustedPrefetchWins: safeCallCount(() => source?.getExhaustedPrefetchWinCount?.() ?? 0),
      earlyPrefetchChecks: safeCallCount(() => source?.getEarlyPrefetchCheckCount?.() ?? 0),
      earlyPrefetchHits: safeCallCount(() => source?.getEarlyPrefetchHitCount?.() ?? 0),
      earlyPrefetchWins: safeCallCount(() => source?.getEarlyPrefetchWinCount?.() ?? 0)
    }
  };
}

export function sanitizeNativeDiagnosticsPayload(raw: unknown): NativePlaybackDiagnostics | null {
  if (!isPlainRecord(raw)) return null;
  const payload = isPlainRecord(raw.data) && raw.sources === undefined ? raw.data : raw;
  if (!isPlainRecord(payload)) return null;
  if (payload.code !== undefined && Number(payload.code) !== 200) return null;

  const rawSources = isPlainRecord(payload.sources) ? payload.sources : null;
  const rawCounters = isPlainRecord(payload.counters) ? payload.counters : null;
  const rawOutcomes = isPlainRecord(payload.sourceOutcomes) ? payload.sourceOutcomes : null;

  if (!rawSources && !rawCounters && !rawOutcomes) return null;

  const sources = {} as Record<DiagnosticSourceKey, { coolingDown: boolean }>;
  for (const key of DIAGNOSTIC_SOURCE_KEYS) {
    const item = rawSources && isPlainRecord(rawSources[key]) ? rawSources[key] : null;
    sources[key] = { coolingDown: item?.coolingDown === true };
  }

  const sourceOutcomes: Record<string, number> = {};
  if (rawOutcomes) {
    const keys = Object.keys(rawOutcomes).sort();
    for (const key of keys) {
      if (!SAFE_OUTCOME_KEY_RE.test(key)) continue;
      const count = safeNonNegInt(rawOutcomes[key]);
      if (count > 0) {
        sourceOutcomes[key] = count;
      }
    }
  }

  const counters: NativeDiagnosticsCounters = {
    kuwoHardRejectExtension: safeNonNegInt(rawCounters?.kuwoHardRejectExtension),
    kuwoCooledTailSearchExpand: safeNonNegInt(rawCounters?.kuwoCooledTailSearchExpand),
    kuwoCooledTailProbe: safeNonNegInt(rawCounters?.kuwoCooledTailProbe),
    kuwoCooledTailWin: safeNonNegInt(rawCounters?.kuwoCooledTailWin),
    prefetchHandoffHit: safeNonNegInt(rawCounters?.prefetchHandoffHit),
    exhaustedPyncmdPublish: safeNonNegInt(rawCounters?.exhaustedPyncmdPublish),
    exhaustedPyncmdHit: safeNonNegInt(rawCounters?.exhaustedPyncmdHit),
    prefetchForegroundYield: safeNonNegInt(rawCounters?.prefetchForegroundYield),
    kugouPrefetchYieldSkip: safeNonNegInt(rawCounters?.kugouPrefetchYieldSkip)
  };

  return {
    sources,
    sourceOutcomes,
    counters
  };
}

export async function fetchAndroidPlaybackDiagnostics(
  fetcher: NativeDiagnosticsFetcher,
  timeoutMs: number = 2000
): Promise<NativePlaybackDiagnostics | null> {
  try {
    const safeTimeout = Math.max(300, Math.min(10000, Math.round(timeoutMs || 2000)));
    const res = await fetcher('/diagnostics/playback', { timeout: safeTimeout });
    return sanitizeNativeDiagnosticsPayload(res);
  } catch {
    return null;
  }
}

function sanitizePlatformToken(raw: unknown): string {
  const token = String(raw ?? '')
    .trim()
    .toLowerCase();
  return ALLOWED_PLATFORM_TOKENS.has(token) ? token : 'unknown';
}

function sanitizeVersionToken(raw: unknown): string {
  const token = String(raw ?? '').trim();
  return SAFE_APP_VERSION_RE.test(token) ? token : 'unknown';
}

function formatMsValue(ms: number | null): string {
  if (ms === null) return '--';
  return `${ms}ms`;
}

export function formatSanitizedDiagnosticsReport(options: {
  platform: string;
  appVersion?: string;
  coordinator: CoordinatorDiagnosticsSnapshot;
  native?: NativePlaybackDiagnostics | null;
  capturedAt?: Date | string;
}): string {
  const platform = sanitizePlatformToken(options.platform);
  const appVersion = sanitizeVersionToken(options.appVersion);
  const capturedIso =
    options.capturedAt instanceof Date
      ? options.capturedAt.toISOString()
      : typeof options.capturedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(options.capturedAt.trim())
        ? options.capturedAt.trim().slice(0, 32)
        : new Date().toISOString();

  const c = options.coordinator;
  const lines: string[] = [
    '[Playback Diagnostics | Sanitized]',
    `platform=${platform} version=${appVersion} capturedAt=${capturedIso}`,
    `recentSwitches=${c.sampleCount} playing=${c.playingCount} cacheHits=${c.cacheHitCount}(${c.cacheHitRatePct === null ? '--' : `${c.cacheHitRatePct}%`}) retries=${c.retryCount} rotations=${c.totalRotations}`,
    `timeout=${safeNonNegInt(c.outcomes.timeout)} noSource=${safeNonNegInt(c.outcomes['no-source'])} cancelled=${safeNonNegInt(c.outcomes.cancelled)} blocked=${safeNonNegInt(c.outcomes['autoplay-blocked'])}`,
    `readyLatency p50=${formatMsValue(c.p50StartMs)} avg=${formatMsValue(c.avgStartMs)} max=${formatMsValue(c.maxStartMs)} p90=${formatMsValue(c.p90StartMs)}`
  ];

  const coordParts: string[] = [];
  const cc = c.counters;
  if (cc.earlyPrefetchHits > 0 || cc.earlyPrefetchChecks > 0) {
    coordParts.push(`earlyPrefetch=${cc.earlyPrefetchWins}/${cc.earlyPrefetchHits}/${cc.earlyPrefetchChecks}`);
  }
  if (cc.exhaustedPrefetchHits > 0 || cc.exhaustedPrefetchChecks > 0) {
    coordParts.push(
      `exhaustedPrefetch=${cc.exhaustedPrefetchWins}/${cc.exhaustedPrefetchHits}/${cc.exhaustedPrefetchChecks}`
    );
  }
  if (cc.pendingStartTakeovers > 0) {
    coordParts.push(`pendingTakeover=${cc.pendingStartTakeovers}`);
  }
  if (cc.earlyOfficialPendingTakeovers > 0) {
    coordParts.push(
      `earlyOfficialTakeover=${cc.earlyOfficialPendingTakeoverWins}/${cc.earlyOfficialPendingTakeovers}`
    );
  }
  if (cc.postNeutralGdWindowGrants > 0) {
    coordParts.push(`gdWindow=${cc.postNeutralGdWindowWins}/${cc.postNeutralGdWindowGrants}`);
  }
  if (cc.soleRotatingTailExtensions > 0) {
    coordParts.push(`tailExt=${cc.soleRotatingTailExtensionWins}/${cc.soleRotatingTailExtensions}`);
  }
  lines.push(`coordinatorCounters=${coordParts.length > 0 ? coordParts.join(' ') : 'none'}`);

  if (options.native) {
    const n = options.native;
    const cooled = DIAGNOSTIC_SOURCE_KEYS.filter((k) => n.sources[k]?.coolingDown);
    const sourceStates = DIAGNOSTIC_SOURCE_KEYS.map(
      (k) => `${k}:${n.sources[k]?.coolingDown ? 'cooldown' : 'ok'}`
    ).join(' ');
    lines.push(`nativeSources=${sourceStates} cooledCount=${cooled.length}`);

    const nc = n.counters;
    const nativeParts: string[] = [];
    if (nc.prefetchHandoffHit > 0) nativeParts.push(`prefetchHandoff=${nc.prefetchHandoffHit}`);
    if (nc.exhaustedPyncmdPublish > 0 || nc.exhaustedPyncmdHit > 0) {
      nativeParts.push(`exhaustedPyncmd=${nc.exhaustedPyncmdHit}/${nc.exhaustedPyncmdPublish}`);
    }
    if (nc.prefetchForegroundYield > 0) nativeParts.push(`fgYield=${nc.prefetchForegroundYield}`);
    if (nc.kugouPrefetchYieldSkip > 0) nativeParts.push(`kugouYieldSkip=${nc.kugouPrefetchYieldSkip}`);
    if (nc.kuwoHardRejectExtension > 0) nativeParts.push(`kuwoHardExt=${nc.kuwoHardRejectExtension}`);
    if (
      nc.kuwoCooledTailSearchExpand > 0 ||
      nc.kuwoCooledTailProbe > 0 ||
      nc.kuwoCooledTailWin > 0
    ) {
      nativeParts.push(
        `kuwoTail=${nc.kuwoCooledTailWin}/${nc.kuwoCooledTailProbe}/${nc.kuwoCooledTailSearchExpand}`
      );
    }
    lines.push(`nativeCounters=${nativeParts.length > 0 ? nativeParts.join(' ') : 'none'}`);

    const outcomeEntries = Object.entries(n.sourceOutcomes);
    if (outcomeEntries.length > 0) {
      const top = outcomeEntries
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 12)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ');
      lines.push(`nativeOutcomes=${top}`);
    }
  } else {
    lines.push('nativeSources=unavailable');
  }

  return lines.join('\n');
}
