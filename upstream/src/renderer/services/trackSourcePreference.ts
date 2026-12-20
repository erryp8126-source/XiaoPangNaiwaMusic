export const TRACK_SOURCE_PREF_STORAGE_KEY = 'playback_track_source_pref_v1';
export const TRACK_SOURCE_PREF_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const TRACK_SOURCE_PREF_MAX_ENTRIES = 240;
export const TRACK_SOURCE_PREF_MAX_BYTES = 24 * 1024;
export const TRACK_SOURCE_PREF_VERSION_DIFF_SEC = 10;

export const ALLOWED_FALLBACK_PROVIDER_KEYS = [
  'pyncmd',
  'gdmusic',
  'migu',
  'kugou',
  'kuwo'
] as const;

export type AllowedFallbackProviderKey = (typeof ALLOWED_FALLBACK_PROVIDER_KEYS)[number];

const ALLOWED_PROVIDER_SET = new Set<string>(ALLOWED_FALLBACK_PROVIDER_KEYS);
const NON_LEARNABLE_TOKENS = new Set([
  'official',
  'custom',
  'lxmusic',
  'qq-bound',
  'local',
  'downloaded',
  'cache',
  'bilibili'
]);

const MAX_CONFIDENCE = 3;
const MIN_PROGRESS_ADVANCE_SEC = 0.35;
const MAX_PROGRESS_JUMP_SEC = 5.0;
const MIN_ABSOLUTE_PROGRESS_SEC = 0.5;
const SHORT_PREVIEW_TARGET_MS = 90_000;

interface TrackPrefEntry {
  /** Whitelisted ordinary fallback provider key */
  p: AllowedFallbackProviderKey;
  /** Last confirmed success timestamp (ms) */
  u: number;
  /** Confidence score (1..3); failure decrements and forgets at <= 0 */
  s: number;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TrackPreferenceIdentityInput {
  id?: string | number | null;
  source?: string | null;
  name?: string | null;
  ar?: Array<{ name?: string | null }> | null;
  song?: { duration?: number | string | null; artists?: Array<{ name?: string | null }> | null } | null;
  al?: { id?: string | number | null } | null;
  dt?: number | string | null;
  duration?: number | string | null;
  isPodcast?: boolean;
  bvid?: string | null;
  isDownloadedTrack?: boolean;
  playMusicUrl?: string | null;
}

export interface LearnableCandidateInfo {
  providerKey?: string | null;
  source?: string | null;
  platform?: string | null;
  strategy?: string | null;
  fromOfficial?: boolean;
  freeTrialInfo?: unknown;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function stripVerifiedSuffix(raw: string): string {
  return raw.replace(/#verified$/i, '');
}

/**
 * Normalize an ordinary fallback provider key into the shared whitelist.
 * Maps `qq` / `joox` -> `gdmusic` to match `playerCore.buildSources`.
 * Rejects official, custom, lxMusic, qq-bound, local, downloaded, cache, bilibili, etc.
 */
export function normalizeTrackFallbackProviderKey(
  raw: string | null | undefined
): AllowedFallbackProviderKey | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripVerifiedSuffix(raw.trim().toLowerCase());
  if (!cleaned || NON_LEARNABLE_TOKENS.has(cleaned)) return null;
  const mapped = cleaned === 'qq' || cleaned === 'joox' ? 'gdmusic' : cleaned;
  return ALLOWED_PROVIDER_SET.has(mapped) ? (mapped as AllowedFallbackProviderKey) : null;
}

/**
 * Derive a learnable whitelisted fallback provider key from the winning playback result.
 * Any signal indicating official, custom, lxMusic, qq-bound, local, downloaded, or cache
 * immediately disqualifies learning.
 */
export function resolveLearnableFallbackProviderKey(
  info: LearnableCandidateInfo | null | undefined
): AllowedFallbackProviderKey | null {
  if (!info || info.fromOfficial || info.freeTrialInfo != null) return null;
  const fields = [info.providerKey, info.source, info.platform, info.strategy];
  for (const field of fields) {
    if (typeof field !== 'string') continue;
    const lowered = stripVerifiedSuffix(field.trim().toLowerCase());
    if (lowered && NON_LEARNABLE_TOKENS.has(lowered)) {
      return null;
    }
  }
  return (
    normalizeTrackFallbackProviderKey(info.providerKey) ??
    normalizeTrackFallbackProviderKey(info.platform) ??
    normalizeTrackFallbackProviderKey(info.source)
  );
}

/**
 * Build a minimal, non-reversible identity key without storing URLs, titles, cookies, or account data.
 * Isolates same-ID tracks across different sources and distinct recording metadata/durations.
 */
export function buildTrackPreferenceIdentity(
  track: TrackPreferenceIdentityInput | null | undefined
): string | null {
  if (!track || track.id === undefined || track.id === null) return null;
  const idStr = String(track.id).trim();
  if (!idStr || /^(?:local_|dl_|BV)/i.test(idStr)) return null;
  if (track.isPodcast || track.isDownloadedTrack || track.bvid) return null;

  const rawSource = String(track.source ?? 'netease')
    .trim()
    .toLowerCase()
    .replace(/[:|]/g, '_');
  if (!rawSource || rawSource === 'local' || rawSource === 'bilibili' || rawSource === 'qq-bound') {
    return null;
  }

  const expectedMs = Number(track.dt ?? track.duration ?? track.song?.duration ?? 0);
  const durationBucket = Number.isFinite(expectedMs) && expectedMs > 0 ? Math.round(expectedMs / 2000) : 0;
  const albumId =
    track.al?.id !== undefined && track.al?.id !== null ? String(track.al.id).trim() : '';
  const artistList = Array.isArray(track.ar)
    ? track.ar
    : Array.isArray(track.song?.artists)
      ? track.song.artists
      : [];
  const artistsNorm = artistList
    .map((a) => String(a?.name ?? '').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
  const titleNorm = String(track.name ?? '').trim().toLowerCase();
  const fp = fnv1aHex(`${rawSource}|${idStr}|d${durationBucket}|a${albumId}|ar:${artistsNorm}|t:${titleNorm}`);
  return `${rawSource}:${idStr}:r${fp}`;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function isValidIdentityKey(key: string): boolean {
  if (!key || key.length > 160) return false;
  if (/https?:\/\/|cookie|token|secret/i.test(key)) return false;
  return /^[a-z0-9._-]+:[^:|]+:r[0-9a-f]{8}$/i.test(key);
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

export class TrackSourcePreferenceStore {
  private readonly storageKey: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly nowFn: () => number;
  private readonly getStorage: () => StorageLike | null;
  private entries = new Map<string, TrackPrefEntry>();
  private loaded = false;

  constructor(
    options: {
      storageKey?: string;
      ttlMs?: number;
      maxEntries?: number;
      maxBytes?: number;
      nowFn?: () => number;
      storage?: StorageLike | null;
    } = {}
  ) {
    this.storageKey = options.storageKey ?? TRACK_SOURCE_PREF_STORAGE_KEY;
    this.ttlMs = Math.max(1000, options.ttlMs ?? TRACK_SOURCE_PREF_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? TRACK_SOURCE_PREF_MAX_ENTRIES);
    this.maxBytes = Math.max(256, options.maxBytes ?? TRACK_SOURCE_PREF_MAX_BYTES);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.getStorage =
      options.storage !== undefined ? () => options.storage ?? null : getDefaultStorage;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.reloadFromStorage();
  }

  public reloadFromStorage(): void {
    this.loaded = true;
    this.entries.clear();
    const storage = this.getStorage();
    if (!storage) return;
    let raw: string | null = null;
    try {
      raw = storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw || utf8ByteLength(raw) > this.maxBytes * 2) return;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const now = this.nowFn();
      const loadedItems: Array<[string, TrackPrefEntry]> = [];
      for (const [identity, val] of Object.entries(parsed)) {
        if (!isValidIdentityKey(identity) || !val || typeof val !== 'object') continue;
        const rec = val as { p?: unknown; u?: unknown; s?: unknown };
        const p = normalizeTrackFallbackProviderKey(typeof rec.p === 'string' ? rec.p : null);
        const u = Number(rec.u);
        const s = Number(rec.s);
        if (!p || !Number.isFinite(u) || u <= 0 || now - u >= this.ttlMs || now < u - 60_000) {
          continue;
        }
        const score = Number.isFinite(s) ? Math.max(1, Math.min(MAX_CONFIDENCE, Math.trunc(s))) : 1;
        loadedItems.push([identity, { p, u, s: score }]);
      }
      loadedItems.sort((a, b) => a[1].u - b[1].u);
      for (const [k, v] of loadedItems.slice(-this.maxEntries)) {
        this.entries.set(k, v);
      }
    } catch {
      // Silently ignore corrupted storage payloads without clearing unrelated user keys
      this.entries.clear();
    }
  }

  private pruneAndSerialize(): string {
    const now = this.nowFn();
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (now - entry.u >= this.ttlMs || now < entry.u - 60_000) {
        this.entries.delete(key);
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    let json = JSON.stringify(Object.fromEntries(this.entries.entries()));
    while (utf8ByteLength(json) > this.maxBytes && this.entries.size > 0) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      json = JSON.stringify(Object.fromEntries(this.entries.entries()));
    }
    return json;
  }

  private persist(): void {
    const storage = this.getStorage();
    if (!storage) return;
    try {
      const serialized = this.pruneAndSerialize();
      if (this.entries.size === 0) {
        storage.removeItem(this.storageKey);
      } else {
        storage.setItem(this.storageKey, serialized);
      }
    } catch {
      // Silently degrade on QuotaExceededError or blocked storage; never wipe user data
    }
  }

  public getPreferredProvider(identity: string | null | undefined): AllowedFallbackProviderKey | null {
    if (!identity || !isValidIdentityKey(identity)) return null;
    this.ensureLoaded();
    const entry = this.entries.get(identity);
    if (!entry) return null;
    const now = this.nowFn();
    if (now - entry.u >= this.ttlMs || now < entry.u - 60_000) {
      this.entries.delete(identity);
      this.persist();
      return null;
    }
    return entry.p;
  }

  public recordConfirmedSuccess(
    identity: string | null | undefined,
    rawProviderKey: string | null | undefined
  ): boolean {
    if (!identity || !isValidIdentityKey(identity)) return false;
    const key = normalizeTrackFallbackProviderKey(rawProviderKey);
    if (!key) return false;
    this.ensureLoaded();
    const prev = this.entries.get(identity);
    const nextScore = prev && prev.p === key ? Math.min(MAX_CONFIDENCE, prev.s + 1) : 1;
    // Refresh insertion order for LRU eviction
    this.entries.delete(identity);
    this.entries.set(identity, { p: key, u: this.nowFn(), s: nextScore });
    this.persist();
    return true;
  }

  public recordPlaybackFailure(
    identity: string | null | undefined,
    rawProviderKey: string | null | undefined
  ): boolean {
    if (!identity || !isValidIdentityKey(identity)) return false;
    const key = normalizeTrackFallbackProviderKey(rawProviderKey);
    if (!key) return false;
    this.ensureLoaded();
    const prev = this.entries.get(identity);
    if (!prev || prev.p !== key) return false;
    if (prev.s <= 1) {
      this.entries.delete(identity);
    } else {
      this.entries.delete(identity);
      this.entries.set(identity, { p: prev.p, u: this.nowFn(), s: prev.s - 1 });
    }
    this.persist();
    return true;
  }

  public clear(): void {
    this.entries.clear();
    this.loaded = true;
    const storage = this.getStorage();
    if (!storage) return;
    try {
      storage.removeItem(this.storageKey);
    } catch {
      // ignore storage failure
    }
  }

  public size(): number {
    this.ensureLoaded();
    const now = this.nowFn();
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (now - entry.u >= this.ttlMs || now < entry.u - 60_000) {
        this.entries.delete(key);
      }
    }
    return this.entries.size;
  }
}

export interface TrackPlaybackSample {
  sound: object | null;
  url: string;
  trackId: string | number | null | undefined;
  trackSource?: string | null;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  freeTrialInfo?: unknown;
}

export interface TrackSourceLearnerOptions {
  identity: string;
  providerKey: AllowedFallbackProviderKey;
  targetTrackId: string | number;
  targetTrackSource?: string | null;
  expectedDurationMs: number;
  startUrl: string;
  isStillCurrent: () => boolean;
  hasPlayIntent: () => boolean;
  sample: () => TrackPlaybackSample | null;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  firstSampleDelayMs?: number;
  secondSampleDelayMs?: number;
}

export interface TrackSourceLearnerHandle {
  dispose: () => void;
  isDone: () => boolean;
}

function isReliableOnlineDuration(
  measuredDurationSec: number,
  expectedDurationMs: number,
  freeTrialInfo?: unknown
): boolean {
  if (freeTrialInfo != null) return false;
  if (!Number.isFinite(measuredDurationSec) || measuredDurationSec <= 0) return false;
  const expectedMs = Number(expectedDurationMs) || 0;
  if (expectedMs >= SHORT_PREVIEW_TARGET_MS && measuredDurationSec * 1000 < expectedMs * 0.55) {
    return false;
  }
  if (expectedMs >= 1000) {
    const diffSec = Math.abs(measuredDurationSec - expectedMs / 1000);
    if (diffSec > TRACK_SOURCE_PREF_VERSION_DIFF_SEC) {
      return false;
    }
  }
  return true;
}

/**
 * Only learn a track's fallback provider after two live playback progress samples
 * from the exact same active request/sound/URL confirm non-trial, duration-consistent audio.
 */
export function createTrackSourceLearner(
  store: TrackSourcePreferenceStore,
  options: TrackSourceLearnerOptions
): TrackSourceLearnerHandle {
  const schedule = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.clearTimer ?? ((h) => clearTimeout(h));
  const firstDelay = options.firstSampleDelayMs ?? 900;
  const secondDelay = options.secondSampleDelayMs ?? 700;
  const expectedId = String(options.targetTrackId).trim();
  const expectedSource = String(options.targetTrackSource ?? '').trim().toLowerCase();

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstSample: TrackPlaybackSample | null = null;

  const stop = () => {
    disposed = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const validSample = (s: TrackPlaybackSample | null): s is TrackPlaybackSample => {
    if (disposed || !s || !s.sound || !s.playing) return false;
    if (!options.isStillCurrent() || !options.hasPlayIntent()) return false;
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
      store.recordConfirmedSuccess(options.identity, options.providerKey);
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

  return {
    dispose: stop,
    isDone: () => disposed
  };
}

export const trackSourcePreferenceStore = new TrackSourcePreferenceStore();
