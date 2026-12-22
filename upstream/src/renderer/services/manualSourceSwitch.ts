import type { Platform, SongResult } from '@/types/music';
import { isRestrictedAudioPreview } from '@/utils/audioPreview';

export type ManualSourceTargetPlatform = Platform | 'official';

export type ManualSourceSwitchBlockReason =
  | 'no-track'
  | 'offline'
  | 'paused'
  | 'local-or-downloaded'
  | 'bilibili-unsupported'
  | 'unsupported-track'
  | 'android-cache-isolation-unsupported'
  | 'source-disabled'
  | 'source-not-configured';

export interface ManualSourceSwitchEligibility {
  eligible: boolean;
  reason?: ManualSourceSwitchBlockReason;
  message?: string;
  numericSongId?: number;
  currentSourceId: string | null;
  isManualOverride: boolean;
}

export interface ManualSourceSwitchResult {
  ok: boolean;
  outcome: 'switched' | 'failed' | 'cancelled' | 'unavailable';
  reason?: string;
  message?: string;
  platform?: ManualSourceTargetPlatform;
  sourceId?: string;
  positionSec?: number;
  durationMs?: number;
  recovered?: boolean;
}

export interface ManualSourceOptionItem {
  id: string;
  platform: ManualSourceTargetPlatform;
  label: string;
  group: 'official' | 'unblock' | 'extended' | 'plugin';
  available: boolean;
  lxScriptId?: string;
  isSavedPreference: boolean;
}

export const MANUAL_SOURCE_DISPLAY_LABELS: Record<ManualSourceTargetPlatform, string> = {
  official: '官方源',
  migu: '咪咕',
  kugou: '酷狗',
  kuwo: '酷我',
  pyncmd: '网易备用',
  gdmusic: 'GD 扩展源',
  lxMusic: 'LX 脚本',
  custom: '自定义 API',
  qq: 'GD 扩展源',
  joox: 'GD 扩展源'
};

export interface ManualSourceSwitchState {
  isSwitching: boolean;
  switchingSongId: string | null;
  switchingPlatform: ManualSourceTargetPlatform | null;
  switchingSourceId: string | null;
  lastResult: ManualSourceSwitchResult | null;
}

export interface ManualSourceSettingsLike {
  enableMusicUnblock?: boolean;
  enabledMusicSources?: string[];
  customApiPlugin?: unknown;
  activeLxMusicApiId?: string | null;
  lxMusicScripts?: Array<{
    id: string;
    name?: string;
    script?: string;
    enabled?: boolean;
  }>;
}

export interface ManualSourceConfigLike {
  sources: Platform[];
  type: 'manual' | 'auto';
  lxScriptId?: string;
}

export interface ManualSourceEligibilityInput {
  song: Partial<SongResult> & { bvid?: unknown } | null | undefined;
  isOffline: boolean;
  isPlaying: boolean;
  userPlayIntent: boolean;
  isAndroid: boolean;
  supportsManualSourceNoCache: boolean;
  isExternalTrack?: boolean;
  currentConfig?: ManualSourceConfigLike | null;
  settings?: ManualSourceSettingsLike | null;
  targetPlatform?: string | null;
  lxScriptId?: string | null;
}

export interface ManualSourceResolvedCandidate {
  url: string;
  source?: string;
  strategy?: string;
  platform?: string;
  br?: number;
  type?: string;
  encodeType?: string;
  level?: string;
  quality?: string;
  time?: number;
  dt?: number;
  freeTrialInfo?: unknown;
  fromOfficial?: boolean;
}

export interface ManualSourceSwitchSnapshot {
  song: SongResult;
  url: string;
  positionSec: number;
}

export interface ManualSourceHandoffResult {
  outcome: 'playing' | 'failed' | 'cancelled' | 'autoplay-blocked';
  handoffEpoch: number;
}

export interface ExecuteManualSourceSwitchRequest {
  sourcePlatform: string;
  isAuto?: boolean;
  lxScriptId?: string;
  timeoutMs?: number;
}

export interface ManualSourceSwitchDeps {
  getCurrentSong: () => SongResult | null | undefined;
  getCurrentUrl: () => string;
  getSessionEpoch: () => number;
  getLivePositionSec: () => number;
  isOffline: () => boolean;
  isPlaying: () => boolean;
  getUserPlayIntent: () => boolean;
  isAndroid: () => boolean;
  supportsManualSourceNoCache: () => boolean;
  isExternalTrack?: (song: Partial<SongResult>) => boolean;
  getSettings: () => ManualSourceSettingsLike | null | undefined;
  getSongConfig: (songId: string | number) => ManualSourceConfigLike | null;
  setSongConfig: (
    songId: string | number,
    sources: Platform[],
    type: 'manual' | 'auto',
    lxScriptId?: string
  ) => void;
  clearSongConfig: (songId: string | number) => void;
  resolveSingleProvider: (params: {
    song: SongResult;
    numericSongId: number;
    platform: ManualSourceTargetPlatform;
    lxScriptId?: string;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<ManualSourceResolvedCandidate | null>;
  probeUrl: (
    url: string,
    options: { expectedDurationMs: number; bitrateBps?: number; signal: AbortSignal; timeoutMs: number }
  ) => Promise<boolean>;
  buildCandidateSong: (params: {
    originalSong: SongResult;
    candidate: ManualSourceResolvedCandidate;
    platform: ManualSourceTargetPlatform;
    lxScriptId?: string;
    useNoCacheIsolation: boolean;
  }) => SongResult;
  startHandoff: (candidateSong: SongResult, seekSec: number) => Promise<ManualSourceHandoffResult>;
  rollbackOriginal: (snapshot: ManualSourceSwitchSnapshot, seekSec: number) => Promise<boolean>;
  updatePlaylistSong: (song: SongResult) => Promise<void> | void;
  onStateChange?: (state: ManualSourceSwitchState) => void;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

const DEFAULT_UNBLOCK_SOURCES = ['pyncmd', 'gdmusic', 'migu', 'kugou', 'kuwo'];
const VALID_MANUAL_PLATFORMS = new Set<ManualSourceTargetPlatform>([
  'official',
  'pyncmd',
  'gdmusic',
  'migu',
  'kugou',
  'kuwo',
  'lxMusic',
  'custom'
]);
const DEFAULT_SWITCH_RESOLVE_TIMEOUT_MS = 8000;

export function createInitialManualSourceSwitchState(): ManualSourceSwitchState {
  return {
    isSwitching: false,
    switchingSongId: null,
    switchingPlatform: null,
    switchingSourceId: null,
    lastResult: null
  };
}

/**
 * Strip path, query, fragment, and credentials before any URL can enter logs.
 */
export function redactUrlForLog(url: string | null | undefined): string {
  if (!url || typeof url !== 'string') return '[empty-url]';
  const trimmed = url.trim();
  if (!trimmed) return '[empty-url]';
  if (/^local:\/\//i.test(trimmed)) return 'local://[redacted]';
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== 'null') {
      return parsed.origin;
    }
    return parsed.protocol ? `${parsed.protocol}//[redacted]` : '[redacted-url]';
  } catch {
    return '[redacted-url]';
  }
}

export function normalizeManualSourcePlatform(platform: string | null | undefined): ManualSourceTargetPlatform | null {
  const raw = String(platform || '').trim();
  if (!raw) return null;
  if (raw === 'qq' || raw === 'joox') return 'gdmusic';
  if (VALID_MANUAL_PLATFORMS.has(raw as ManualSourceTargetPlatform)) {
    return raw as ManualSourceTargetPlatform;
  }
  return null;
}

export function formatManualSourceId(
  platform: ManualSourceTargetPlatform,
  lxScriptId?: string | null
): string {
  const cleanScriptId = typeof lxScriptId === 'string' ? lxScriptId.trim() : '';
  if (platform === 'lxMusic' && cleanScriptId) {
    return `lxMusic:${cleanScriptId}`;
  }
  return platform;
}

export function isNumericNeteaseSongId(id: unknown): number | null {
  if (typeof id === 'number') {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return id;
  }
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  return numeric;
}

export function resolveCurrentSourceId(
  config: ManualSourceConfigLike | null | undefined,
  activeLxMusicApiId?: string | null
): string | null {
  if (!config || !Array.isArray(config.sources) || config.sources.length === 0) return null;
  const first = config.sources[0];
  if (first === 'lxMusic') {
    const scriptId = config.lxScriptId?.trim() || activeLxMusicApiId?.trim() || '';
    return scriptId ? `lxMusic:${scriptId}` : 'lxMusic';
  }
  return first;
}

export function isManualSourceEnabled(
  platform: ManualSourceTargetPlatform,
  settings: ManualSourceSettingsLike | null | undefined,
  lxScriptId?: string | null
): { enabled: boolean; reason?: 'source-disabled' | 'source-not-configured'; message?: string; resolvedScriptId?: string } {
  if (platform === 'official') {
    return { enabled: true };
  }

  if (platform === 'custom') {
    if (Boolean(settings?.customApiPlugin)) {
      return { enabled: true };
    }
    return {
      enabled: false,
      reason: 'source-not-configured',
      message: '自定义 API 尚未配置'
    };
  }

  if (settings?.enableMusicUnblock === false) {
    return {
      enabled: false,
      reason: 'source-disabled',
      message: '备用音源解析功能已在设置中关闭'
    };
  }

  if (platform === 'lxMusic') {
    const scripts = Array.isArray(settings?.lxMusicScripts) ? settings!.lxMusicScripts! : [];
    const targetId = lxScriptId?.trim() || settings?.activeLxMusicApiId?.trim() || '';
    if (!targetId) {
      return {
        enabled: false,
        reason: 'source-not-configured',
        message: '未配置可用的落雪音源脚本'
      };
    }
    const matched = scripts.find(
      (script) => script && script.id === targetId && Boolean(script.script) && script.enabled !== false
    );
    if (!matched) {
      return {
        enabled: false,
        reason: 'source-disabled',
        message: '所选落雪音源脚本不可用或已停用'
      };
    }
    return { enabled: true, resolvedScriptId: matched.id };
  }

  const configured = Array.isArray(settings?.enabledMusicSources) && settings!.enabledMusicSources!.length > 0
    ? settings!.enabledMusicSources!
    : DEFAULT_UNBLOCK_SOURCES;
  const normalizedSet = new Set(
    configured.map((s) => (s === 'qq' || s === 'joox' ? 'gdmusic' : String(s || '').trim()))
  );
  if (!normalizedSet.has(platform)) {
    return {
      enabled: false,
      reason: 'source-disabled',
      message: `来源 ${platform} 当前未启用`
    };
  }
  return { enabled: true };
}

export function formatManualSourceLabel(
  sourceId: string | null | undefined,
  settings?: ManualSourceSettingsLike | null
): string {
  const raw = String(sourceId || '').trim();
  if (!raw) return '自动选择';
  if (raw.startsWith('lxMusic:')) {
    const scriptId = raw.slice('lxMusic:'.length).trim();
    const matched = settings?.lxMusicScripts?.find((s) => s && s.id === scriptId);
    if (matched?.name) return matched.name;
    return MANUAL_SOURCE_DISPLAY_LABELS.lxMusic;
  }
  const normalized = normalizeManualSourcePlatform(raw);
  return normalized ? MANUAL_SOURCE_DISPLAY_LABELS[normalized] : raw;
}

export function buildManualSourceCandidateList(
  settings: ManualSourceSettingsLike | null | undefined,
  currentConfig: ManualSourceConfigLike | null | undefined,
  options: { includeOfficial?: boolean; onlyAvailable?: boolean } = {}
): ManualSourceOptionItem[] {
  const includeOfficial = options.includeOfficial !== false;
  const onlyAvailable = options.onlyAvailable !== false;
  const savedSourceId = resolveCurrentSourceId(currentConfig, settings?.activeLxMusicApiId);
  const items: ManualSourceOptionItem[] = [];

  if (includeOfficial) {
    items.push({
      id: 'official',
      platform: 'official',
      label: MANUAL_SOURCE_DISPLAY_LABELS.official,
      group: 'official',
      available: true,
      isSavedPreference: savedSourceId === 'official'
    });
  }

  const builtins: Array<{ platform: ManualSourceTargetPlatform; group: 'unblock' | 'extended' }> = [
    { platform: 'migu', group: 'unblock' },
    { platform: 'kugou', group: 'unblock' },
    { platform: 'kuwo', group: 'unblock' },
    { platform: 'pyncmd', group: 'unblock' },
    { platform: 'gdmusic', group: 'extended' }
  ];

  for (const entry of builtins) {
    const status = isManualSourceEnabled(entry.platform, settings);
    if (onlyAvailable && !status.enabled) continue;
    items.push({
      id: entry.platform,
      platform: entry.platform,
      label: MANUAL_SOURCE_DISPLAY_LABELS[entry.platform],
      group: entry.group,
      available: status.enabled,
      isSavedPreference: savedSourceId === entry.platform
    });
  }

  const scripts = Array.isArray(settings?.lxMusicScripts) ? settings!.lxMusicScripts! : [];
  for (const script of scripts) {
    if (!script || !script.id) continue;
    const status = isManualSourceEnabled('lxMusic', settings, script.id);
    if (onlyAvailable && !status.enabled) continue;
    const id = formatManualSourceId('lxMusic', script.id);
    items.push({
      id,
      platform: 'lxMusic',
      label: script.name || MANUAL_SOURCE_DISPLAY_LABELS.lxMusic,
      group: 'plugin',
      available: status.enabled,
      lxScriptId: script.id,
      isSavedPreference: savedSourceId === id
    });
  }

  const customStatus = isManualSourceEnabled('custom', settings);
  if (!onlyAvailable || customStatus.enabled) {
    items.push({
      id: 'custom',
      platform: 'custom',
      label: MANUAL_SOURCE_DISPLAY_LABELS.custom,
      group: 'plugin',
      available: customStatus.enabled,
      isSavedPreference: savedSourceId === 'custom'
    });
  }

  return items;
}

export function clearSongManualPlaybackFields(song: SongResult): SongResult {
  return {
    ...song,
    playMusicUrl: undefined,
    expiredAt: undefined,
    manualSourceNoCache: undefined,
    discardPartialAudioCache: undefined,
    playbackMeta: undefined
  };
}

export function resolveRollbackSong(
  snapshot: ManualSourceSwitchSnapshot,
  nowMs: number = Date.now()
): SongResult | null {
  if (!snapshot?.song?.id && !snapshot?.url) return null;
  const rawUrl = typeof snapshot.url === 'string' ? snapshot.url.trim() : '';
  if (rawUrl.startsWith('local://')) {
    return {
      ...snapshot.song,
      playMusicUrl: rawUrl
    };
  }
  if (snapshot.song.temporaryDowngrade) {
    return {
      ...snapshot.song,
      playMusicUrl: rawUrl || undefined,
      expiredAt: 1
    };
  }
  const existingExpiry = snapshot.song.expiredAt;
  if (typeof existingExpiry === 'number' && existingExpiry > 0 && existingExpiry <= nowMs) {
    // Do not blindly extend an already-expired signed URL; force clean re-resolution of original source.
    return {
      ...snapshot.song,
      playMusicUrl: undefined,
      expiredAt: undefined
    };
  }
  return {
    ...snapshot.song,
    playMusicUrl: rawUrl || undefined
  };
}

export function clampResumePosition(rawPositionSec: number, durationSec: number): number {
  if (!Number.isFinite(rawPositionSec) || rawPositionSec <= 0) return 0;
  if (Number.isFinite(durationSec) && durationSec > 1) {
    return Math.max(0, Math.min(rawPositionSec, Math.max(0, durationSec - 0.5)));
  }
  return rawPositionSec;
}

export function evaluateManualSourceSwitchEligibility(
  input: ManualSourceEligibilityInput
): ManualSourceSwitchEligibility {
  const currentSourceId = resolveCurrentSourceId(input.currentConfig, input.settings?.activeLxMusicApiId);
  const isManualOverride = input.currentConfig?.type === 'manual';
  const base = { currentSourceId, isManualOverride };
  const song = input.song;

  if (!song || song.id === undefined || song.id === null || String(song.id).trim() === '') {
    return {
      ...base,
      eligible: false,
      reason: 'no-track',
      message: '当前没有正在播放的歌曲'
    };
  }

  const idStr = String(song.id).trim();
  const playUrl = typeof song.playMusicUrl === 'string' ? song.playMusicUrl : '';

  if (song.isPodcast) {
    return {
      ...base,
      eligible: false,
      reason: 'unsupported-track',
      message: '当前节目暂不支持单曲切源'
    };
  }

  if (
    song.isDownloadedTrack ||
    song.source === 'local' ||
    playUrl.startsWith('local://') ||
    /^(?:local_|dl_)/.test(idStr)
  ) {
    return {
      ...base,
      eligible: false,
      reason: 'local-or-downloaded',
      message: '本地或已下载歌曲无需切换在线音源'
    };
  }

  if (song.source === 'bilibili' || Boolean(song.bvid) || /^BV[0-9A-Za-z]+/.test(idStr)) {
    return {
      ...base,
      eligible: false,
      reason: 'bilibili-unsupported',
      message: 'B站视频不支持切换音源'
    };
  }

  const numericSongId = isNumericNeteaseSongId(song.id);
  if (
    input.isExternalTrack ||
    song.source === 'external' ||
    idStr.startsWith('ext_') ||
    numericSongId === null
  ) {
    return {
      ...base,
      eligible: false,
      reason: 'unsupported-track',
      message: '当前曲目暂不支持可靠单曲切源'
    };
  }

  if (input.isOffline) {
    return {
      ...base,
      eligible: false,
      reason: 'offline',
      message: '当前处于离线状态，无法切换音源'
    };
  }

  if (!input.isPlaying || !input.userPlayIntent) {
    return {
      ...base,
      eligible: false,
      reason: 'paused',
      message: '请先播放当前歌曲后再切换音源'
    };
  }

  if (input.isAndroid && !input.supportsManualSourceNoCache) {
    return {
      ...base,
      eligible: false,
      reason: 'android-cache-isolation-unsupported',
      message: '当前原生播放内核不支持缓存隔离切源，已安全禁用'
    };
  }

  if (input.targetPlatform !== undefined && input.targetPlatform !== null && input.targetPlatform !== '') {
    const normalized = normalizeManualSourcePlatform(input.targetPlatform);
    if (!normalized) {
      return {
        ...base,
        eligible: false,
        reason: 'source-disabled',
        message: '不支持的音源类型'
      };
    }
    const sourceStatus = isManualSourceEnabled(normalized, input.settings, input.lxScriptId);
    if (!sourceStatus.enabled) {
      return {
        ...base,
        eligible: false,
        reason: sourceStatus.reason,
        message: sourceStatus.message
      };
    }
  }

  return {
    ...base,
    eligible: true,
    numericSongId
  };
}

export function createManualSourceSwitchController(deps: ManualSourceSwitchDeps) {
  let state: ManualSourceSwitchState = createInitialManualSourceSwitchState();
  let switchSeq = 0;
  let activeAbort: AbortController | null = null;
  const log = deps.logger ?? console;

  const emitState = (next: ManualSourceSwitchState) => {
    state = next;
    deps.onStateChange?.({ ...state });
  };

  const getState = (): ManualSourceSwitchState => ({ ...state });

  const getEligibility = (
    targetPlatform?: string | null,
    lxScriptId?: string | null,
    settingsOverride?: ManualSourceSettingsLike | null
  ): ManualSourceSwitchEligibility => {
    const song = deps.getCurrentSong();
    const isExt = Boolean(song && deps.isExternalTrack?.(song));
    const currentConfig = song?.id != null ? deps.getSongConfig(song.id) : null;
    return evaluateManualSourceSwitchEligibility({
      song,
      isOffline: deps.isOffline(),
      isPlaying: deps.isPlaying(),
      userPlayIntent: deps.getUserPlayIntent(),
      isAndroid: deps.isAndroid(),
      supportsManualSourceNoCache: deps.supportsManualSourceNoCache(),
      isExternalTrack: isExt,
      currentConfig,
      settings: settingsOverride ?? deps.getSettings(),
      targetPlatform,
      lxScriptId
    });
  };

  const cancelInFlight = () => {
    switchSeq += 1;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (state.isSwitching) {
      emitState({
        ...state,
        isSwitching: false,
        switchingSongId: null,
        switchingPlatform: null,
        switchingSourceId: null
      });
    }
  };

  const finishWithResult = (
    mySeq: number,
    result: ManualSourceSwitchResult
  ): ManualSourceSwitchResult => {
    if (switchSeq === mySeq) {
      activeAbort = null;
      emitState({
        isSwitching: false,
        switchingSongId: null,
        switchingPlatform: null,
        switchingSourceId: null,
        lastResult: result
      });
    }
    return result;
  };

  const switchSource = async (
    request: ExecuteManualSourceSwitchRequest
  ): Promise<ManualSourceSwitchResult> => {
    const normalizedPlatform = normalizeManualSourcePlatform(request.sourcePlatform);
    const requestedScriptId = request.lxScriptId?.trim() || undefined;
    if (!normalizedPlatform) {
      return {
        ok: false,
        outcome: 'unavailable',
        reason: 'source-disabled',
        message: '不支持的音源类型'
      };
    }

    const startSong = deps.getCurrentSong();
    const startSongId = startSong?.id != null ? String(startSong.id).trim() : '';
    const requestedSourceId = formatManualSourceId(normalizedPlatform, requestedScriptId);

    // Duplicate-click guard: ignore concurrent switch to the exact same (songId, sourceId)
    if (
      state.isSwitching &&
      state.switchingSongId === startSongId &&
      state.switchingSourceId === requestedSourceId
    ) {
      return {
        ok: false,
        outcome: 'cancelled',
        reason: 'duplicate-in-flight',
        platform: normalizedPlatform,
        sourceId: requestedSourceId
      };
    }

    const eligibility = getEligibility(normalizedPlatform, requestedScriptId);
    if (!eligibility.eligible || !eligibility.numericSongId || !startSong) {
      const result: ManualSourceSwitchResult = {
        ok: false,
        outcome: 'unavailable',
        reason: eligibility.reason || 'unsupported-track',
        message: eligibility.message || '当前状态不支持切源',
        platform: normalizedPlatform,
        sourceId: requestedSourceId
      };
      emitState({ ...state, lastResult: result });
      return result;
    }

    const sourceStatus = isManualSourceEnabled(normalizedPlatform, deps.getSettings(), requestedScriptId);
    if (!sourceStatus.enabled) {
      const result: ManualSourceSwitchResult = {
        ok: false,
        outcome: 'unavailable',
        reason: sourceStatus.reason || 'source-disabled',
        message: sourceStatus.message || '所选音源当前不可用',
        platform: normalizedPlatform,
        sourceId: requestedSourceId
      };
      emitState({ ...state, lastResult: result });
      return result;
    }

    const effectiveScriptId = normalizedPlatform === 'lxMusic' ? sourceStatus.resolvedScriptId : undefined;
    const sourceId = formatManualSourceId(normalizedPlatform, effectiveScriptId);

    // Double-check duplicate guard with resolved LX script id
    if (
      state.isSwitching &&
      state.switchingSongId === startSongId &&
      state.switchingSourceId === sourceId
    ) {
      return {
        ok: false,
        outcome: 'cancelled',
        reason: 'duplicate-in-flight',
        platform: normalizedPlatform,
        sourceId
      };
    }

    // Cancel any older in-flight switch request before starting a new one
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }

    const mySeq = ++switchSeq;
    const startedAtMs = Date.now();
    const abortController = new AbortController();
    activeAbort = abortController;

    const elapsedMs = () => Math.max(0, Date.now() - startedAtMs);

    const startSessionEpoch = deps.getSessionEpoch();
    const snapshotSong: SongResult = { ...startSong };
    const snapshotUrl = deps.getCurrentUrl();
    const expectedDurationMs =
      Number(startSong.dt || startSong.duration || startSong.song?.duration || 0) || 0;
    const expectedDurationSec = expectedDurationMs / 1000;
    const timeoutMs =
      typeof request.timeoutMs === 'number' && request.timeoutMs > 0
        ? request.timeoutMs
        : DEFAULT_SWITCH_RESOLVE_TIMEOUT_MS;
    const useNoCacheIsolation = deps.isAndroid() && deps.supportsManualSourceNoCache();

    emitState({
      isSwitching: true,
      switchingSongId: startSongId,
      switchingPlatform: normalizedPlatform,
      switchingSourceId: sourceId,
      lastResult: state.lastResult
    });

    const isStillCurrentSession = () =>
      switchSeq === mySeq &&
      !abortController.signal.aborted &&
      !deps.isOffline() &&
      deps.isPlaying() &&
      deps.getUserPlayIntent() &&
      deps.getSessionEpoch() === startSessionEpoch &&
      String(deps.getCurrentSong()?.id ?? '').trim() === startSongId;

    const cancelledResult = (reason: string): ManualSourceSwitchResult => ({
      ok: false,
      outcome: 'cancelled',
      reason,
      platform: normalizedPlatform,
      sourceId
    });

    try {
      log.log?.(`[manualSourceSwitch] Resolving ${sourceId} for song ${eligibility.numericSongId}`);

      const candidate = await deps.resolveSingleProvider({
        song: snapshotSong,
        numericSongId: eligibility.numericSongId,
        platform: normalizedPlatform,
        lxScriptId: effectiveScriptId,
        signal: abortController.signal,
        timeoutMs
      });

      if (!isStillCurrentSession()) {
        return finishWithResult(mySeq, { ...cancelledResult('session-changed'), durationMs: elapsedMs() });
      }

      if (!candidate || typeof candidate.url !== 'string' || !candidate.url.trim()) {
        return finishWithResult(mySeq, {
          ok: false,
          outcome: 'failed',
          reason: 'resolve-empty',
          message: '所选音源未能解析到可用音频',
          platform: normalizedPlatform,
          sourceId,
          durationMs: elapsedMs()
        });
      }

      if (isRestrictedAudioPreview(candidate, expectedDurationMs)) {
        return finishWithResult(mySeq, {
          ok: false,
          outcome: 'failed',
          reason: 'restricted-preview',
          message: '所选音源仅返回试听或异常短片段',
          platform: normalizedPlatform,
          sourceId,
          durationMs: elapsedMs()
        });
      }

      log.log?.(`[manualSourceSwitch] Probing ${sourceId} candidate at ${redactUrlForLog(candidate.url)}`);
      const probeOk = await deps.probeUrl(candidate.url, {
        expectedDurationMs,
        bitrateBps: candidate.br,
        signal: abortController.signal,
        timeoutMs: Math.min(timeoutMs, 3500)
      });

      if (!isStillCurrentSession()) {
        return finishWithResult(mySeq, { ...cancelledResult('session-changed'), durationMs: elapsedMs() });
      }

      if (!probeOk) {
        return finishWithResult(mySeq, {
          ok: false,
          outcome: 'failed',
          reason: 'probe-failed',
          message: '所选音源链接校验未通过，已保留原播放',
          platform: normalizedPlatform,
          sourceId,
          durationMs: elapsedMs()
        });
      }

      // Capture the latest live playback position right at handoff
      const handoffPosSec = clampResumePosition(deps.getLivePositionSec(), expectedDurationSec);
      const candidateSong = deps.buildCandidateSong({
        originalSong: snapshotSong,
        candidate,
        platform: normalizedPlatform,
        lxScriptId: effectiveScriptId,
        useNoCacheIsolation
      });

      const handoff = await deps.startHandoff(candidateSong, handoffPosSec);
      const stillSameHandoff =
        switchSeq === mySeq &&
        deps.getSessionEpoch() === handoff.handoffEpoch &&
        String(deps.getCurrentSong()?.id ?? '').trim() === startSongId;

      if (
        handoff.outcome === 'cancelled' ||
        handoff.outcome === 'autoplay-blocked' ||
        !stillSameHandoff ||
        (handoff.outcome === 'playing' && (!deps.isPlaying() || !deps.getUserPlayIntent()))
      ) {
        return finishWithResult(mySeq, {
          ...cancelledResult(
            handoff.outcome === 'autoplay-blocked' ? 'autoplay-blocked' : 'handoff-cancelled'
          ),
          durationMs: elapsedMs()
        });
      }

      if (handoff.outcome !== 'playing') {
        let recovered = false;
        if (deps.getUserPlayIntent() && !deps.isOffline() && stillSameHandoff) {
          try {
            recovered = await deps.rollbackOriginal(
              {
                song: snapshotSong,
                url: snapshotUrl,
                positionSec: handoffPosSec
              },
              handoffPosSec
            );
          } catch (rollbackErr) {
            log.warn?.(
              '[manualSourceSwitch] Rollback failed:',
              rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
            );
            recovered = false;
          }
        }
        return finishWithResult(mySeq, {
          ok: false,
          outcome: 'failed',
          reason: 'handoff-failed',
          message: recovered ? '新音源起播失败，已恢复原播放' : '新音源起播失败',
          platform: normalizedPlatform,
          sourceId,
          positionSec: handoffPosSec,
          durationMs: elapsedMs(),
          recovered
        });
      }

      // Commit per-song preference and playlist update ONLY after confirmed playback success
      if (normalizedPlatform === 'official') {
        deps.clearSongConfig(startSong.id);
      } else {
        deps.setSongConfig(
          startSong.id,
          [normalizedPlatform],
          request.isAuto ? 'auto' : 'manual',
          effectiveScriptId
        );
      }

      await deps.updatePlaylistSong(candidateSong);

      return finishWithResult(mySeq, {
        ok: true,
        outcome: 'switched',
        platform: normalizedPlatform,
        sourceId,
        positionSec: handoffPosSec,
        durationMs: elapsedMs()
      });
    } catch (err) {
      if (abortController.signal.aborted || !isStillCurrentSession()) {
        return finishWithResult(mySeq, { ...cancelledResult('aborted'), durationMs: elapsedMs() });
      }
      log.error?.(
        '[manualSourceSwitch] Switch failed:',
        err instanceof Error ? err.message : String(err)
      );
      return finishWithResult(mySeq, {
        ok: false,
        outcome: 'failed',
        reason: 'resolve-error',
        message: '所选音源解析失败，已保留原播放',
        platform: normalizedPlatform,
        sourceId,
        durationMs: elapsedMs()
      });
    }
  };

  return {
    getState,
    getEligibility,
    switchSource,
    cancelInFlight
  };
}
