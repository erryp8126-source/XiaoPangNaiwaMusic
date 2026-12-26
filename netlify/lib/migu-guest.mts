/**
 * Shared pure helper for anonymous Migu guest playback eligibility & URL planning.
 * Used by both `netlify/functions/music-api.mts` (`handleMusicUnblock`) and
 * `scripts/offline-coverage-benchmark.mjs` (`evalMigu`).
 *
 * Security & compliance invariants:
 * - Never sends hardcoded `userId` or any user credentials/cookies.
 * - Requires valid IDs without conflict between search item and resource item.
 * - Rejects empty/error resource payloads, negative/invalid metadata, duration mismatches,
 *   and any explicit VIP / login / trial-only / paid-digital-album / disabled flags across
 *   BOTH search and resource objects (calibrated to actual Migu field types verified in R148).
 * - Never treats the `toneFlag=HQ` query parameter as measured 320 kbps audio, and never
 *   relaxes `checkAudioUrlReachable` byte-size probe thresholds (`probeBitrateBps = 320_000`).
 */

const MIGU_SAFE_ID_REGEX = /^(?!0+$)(?!null$)(?!undefined$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/i;
const MIGU_CLOCK_DURATION_REGEX = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?(?:\.\d+)?$/;

export const MIGU_PROBE_BITRATE_FLOOR_BPS = 320_000;
export const MIGU_GUEST_DEFAULT_REPORTED_BITRATE_BPS = 128_000;
export const MIGU_STRICT_DURATION_TOLERANCE_MS = 10_000;
export const MIGU_SHORT_TRACK_DURATION_THRESHOLD_MS = 30_000;
export const MIGU_SHORT_TRACK_DURATION_TOLERANCE_MS = 5_000;
export const MIGU_SEARCH_RESOURCE_CONFLICT_MS = 5_000;

const POSITIVE_RESTRICTION_KEYS = [
  "vipType",
  "isVip",
  "vipFlag",
  "loginListenFlag",
  "auditionsFlag",
  "auditionsType",
  "chargeAuditions",
  "isInDAlbum",
  "preSale",
  "isInSalesPeriod",
] as const;

const ENABLED_STATUS_KEYS = [
  "validStatus",
  "materialValidStatus",
  "listenFlag",
  "hasFullSong",
] as const;

const DURATION_KEYS = [
  "duration",
  "length",
  "songTime",
  "timeLength",
  "playTime",
] as const;

export interface MiguGuestCandidateUrl {
  url: string;
  kind: "format" | "guest_listen";
  declaredFormatType: string;
  probeBitrateBps: number;
  reportedBitrateBps: number;
  expectedSize: number;
}

export interface MiguGuestPlanResult {
  ok: boolean;
  reason: string;
  copyrightId?: string;
  contentId?: string;
  resolvedDurationMs?: number;
  pqSize?: number;
  hqSize?: number;
  candidates: MiguGuestCandidateUrl[];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function joinNamedEntries(list: unknown): string {
  if (!Array.isArray(list)) return "";
  const names: string[] = [];
  for (const entry of list) {
    const raw = typeof entry === "string" ? entry : isPlainObject(entry) ? entry.name : "";
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed) names.push(trimmed);
  }
  return names.join(" / ");
}

/**
 * Extracts Migu candidate artist text aligned with Android `parseMiguTrackCandidate`:
 * prefers non-empty `singers[].name`, then `artists[].name`, then `singer`, then `singerName`,
 * preserving bracketed or bilingual aliases (e.g. `G.E.M.邓紫棋`, `黄丽玲(A-Lin)`).
 */
export function extractMiguCandidateArtists(obj: unknown): string {
  if (!isPlainObject(obj)) return "";
  const fromSingers = joinNamedEntries(obj.singers);
  if (fromSingers) return fromSingers;
  const fromArtists = joinNamedEntries(obj.artists);
  if (fromArtists) return fromArtists;
  const fromSinger = typeof obj.singer === "string" ? obj.singer.trim() : "";
  if (fromSinger) return fromSinger;
  const fromSingerName = typeof obj.singerName === "string" ? obj.singerName.trim() : "";
  if (fromSingerName) return fromSingerName;
  return "";
}

export function normalizeMiguId(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    const str = String(raw);
    return MIGU_SAFE_ID_REGEX.test(str) ? str : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !MIGU_SAFE_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

function checkPositiveRestrictionValue(val: unknown): "clear" | "restricted" | "invalid" {
  if (val === undefined || val === null || val === "" || val === false || val === 0) {
    return "clear";
  }
  if (typeof val === "boolean") {
    return val ? "restricted" : "clear";
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < 0) return "invalid";
    return val > 0 ? "restricted" : "clear";
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return "clear";
    if (/^0+$/.test(trimmed) || trimmed.toLowerCase() === "false") return "clear";
    if (/^-\d/.test(trimmed)) return "invalid";
    return "restricted";
  }
  return "restricted";
}

function checkEnabledStatusValue(val: unknown): "clear" | "disabled" | "invalid" {
  if (val === undefined || val === null || val === "") {
    return "clear";
  }
  if (typeof val === "boolean") {
    return val ? "clear" : "disabled";
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < 0) return "invalid";
    return val === 0 ? "disabled" : "clear";
  }
  if (typeof val === "string") {
    const trimmed = val.trim().toLowerCase();
    if (!trimmed) return "clear";
    if (/^0+$/.test(trimmed) || trimmed === "false") return "disabled";
    if (/^-\d/.test(trimmed)) return "invalid";
    return "clear";
  }
  return "invalid";
}

function checkObjectRestrictionAndValidity(obj: Record<string, any>): { ok: true } | { ok: false; reason: string } {
  for (const key of POSITIVE_RESTRICTION_KEYS) {
    const status = checkPositiveRestrictionValue(obj[key]);
    if (status === "invalid") return { ok: false, reason: `invalid_${key}` };
    if (status === "restricted") return { ok: false, reason: `restricted_${key}` };
  }

  const rawAudLen = obj.auditionsLength;
  if (rawAudLen !== undefined && rawAudLen !== null && rawAudLen !== "") {
    if (typeof rawAudLen !== "number" && typeof rawAudLen !== "string") {
      return { ok: false, reason: "invalid_auditionsLength" };
    }
    const audLen = Number(rawAudLen);
    if (!Number.isFinite(audLen) || audLen < 0) {
      return { ok: false, reason: "invalid_auditionsLength" };
    }
    if (audLen > 0) {
      return { ok: false, reason: "restricted_auditionsLength" };
    }
  }

  const rawAudStart = obj.auditionsStartTime;
  if (rawAudStart !== undefined && rawAudStart !== null && rawAudStart !== "") {
    if (typeof rawAudStart !== "number" && typeof rawAudStart !== "string") {
      return { ok: false, reason: "invalid_auditionsStartTime" };
    }
    const audStart = Number(rawAudStart);
    if (!Number.isFinite(audStart) || audStart < 0) {
      return { ok: false, reason: "invalid_auditionsStartTime" };
    }
  }

  for (const key of ENABLED_STATUS_KEYS) {
    const status = checkEnabledStatusValue(obj[key]);
    if (status === "invalid") return { ok: false, reason: `invalid_${key}` };
    if (status === "disabled") return { ok: false, reason: `disabled_${key}` };
  }

  const toneControl = obj.toneControl;
  if (toneControl !== undefined && toneControl !== null && toneControl !== "") {
    if (typeof toneControl !== "string") {
      return { ok: false, reason: "invalid_toneControl" };
    }
    const trimmedTone = toneControl.trim();
    if (trimmedTone && /^0+$/.test(trimmedTone)) {
      return { ok: false, reason: "disabled_toneControl" };
    }
  }

  return { ok: true };
}

function parseStrictDurationFieldsMs(obj: Record<string, any>): { valid: boolean; durationMs: number } {
  let resolved = 0;
  for (const key of DURATION_KEYS) {
    const raw = obj[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw) || raw < 0) return { valid: false, durationMs: 0 };
      if (raw === 0) continue;
      const ms = raw < 10_000 ? Math.round(raw * 1000) : Math.round(raw);
      if (resolved === 0) resolved = ms;
      continue;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("-")) return { valid: false, durationMs: 0 };
      const clock = MIGU_CLOCK_DURATION_REGEX.exec(trimmed);
      if (clock) {
        const p1 = Number(clock[1] || 0);
        const p2 = Number(clock[2] || 0);
        const p3 = clock[3] !== undefined ? Number(clock[3]) : null;
        const sec = p3 !== null ? p1 * 3600 + p2 * 60 + p3 : p1 * 60 + p2;
        if (sec > 0 && resolved === 0) resolved = sec * 1000;
        continue;
      }
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) return { valid: false, durationMs: 0 };
      if (num === 0) continue;
      const ms = num < 10_000 ? Math.round(num * 1000) : Math.round(num);
      if (resolved === 0) resolved = ms;
      continue;
    }
    return { valid: false, durationMs: 0 };
  }
  return { valid: true, durationMs: resolved };
}

function isSuccessResponseCode(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw !== "string" && typeof raw !== "number") return false;
  const trimmed = String(raw).trim();
  if (!trimmed) return true;
  return /^0+$/.test(trimmed) || trimmed === "200";
}

function isTargetDurationConsistent(expectedDurationMs: number, candidateDurationMs: number): boolean {
  if (expectedDurationMs <= 0 || candidateDurationMs <= 0) return true;
  const maxDiffMs =
    expectedDurationMs <= MIGU_SHORT_TRACK_DURATION_THRESHOLD_MS
      ? MIGU_SHORT_TRACK_DURATION_TOLERANCE_MS
      : MIGU_STRICT_DURATION_TOLERANCE_MS;
  return Math.abs(candidateDurationMs - expectedDurationMs) <= maxDiffMs;
}

function inferFormatReportedBitrateBps(formatType: string): number {
  switch (formatType) {
    case "SQ":
    case "ZQ":
    case "ZQ24":
    case "Z3D":
      return 999_000;
    case "HQ":
      return 320_000;
    case "LQ":
      return 64_000;
    case "PQ":
    default:
      return MIGU_GUEST_DEFAULT_REPORTED_BITRATE_BPS;
  }
}

/**
 * Fast pre-check on a ranked `search_all.do` item before issuing `resourceinfo.do`.
 */
export function precheckMiguSearchCandidate(
  searchItem: unknown,
  expectedDurationMs: number = 0
): { ok: true; copyrightId: string; contentId: string; searchDurationMs: number } | { ok: false; reason: string } {
  if (!isPlainObject(searchItem)) {
    return { ok: false, reason: "invalid_search_item" };
  }
  if (!Number.isFinite(expectedDurationMs) || expectedDurationMs < 0) {
    return { ok: false, reason: "invalid_expected_duration" };
  }
  const copyrightId = normalizeMiguId(searchItem.copyrightId);
  const contentId = normalizeMiguId(searchItem.contentId);
  if (!copyrightId || !contentId) {
    return { ok: false, reason: "invalid_id" };
  }
  const searchFlags = checkObjectRestrictionAndValidity(searchItem);
  if (!searchFlags.ok) {
    return searchFlags;
  }
  const searchDur = parseStrictDurationFieldsMs(searchItem);
  if (!searchDur.valid) {
    return { ok: false, reason: "invalid_search_duration" };
  }
  if (searchDur.durationMs > 0 && !isTargetDurationConsistent(expectedDurationMs, searchDur.durationMs)) {
    return { ok: false, reason: "search_duration_mismatch" };
  }
  return {
    ok: true,
    copyrightId,
    contentId,
    searchDurationMs: searchDur.durationMs,
  };
}

export function buildMiguGuestListenUrl(copyrightId: string, contentId: string): string {
  return `https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=${encodeURIComponent(copyrightId)}&contentId=${encodeURIComponent(contentId)}&toneFlag=HQ&resourceType=2&netType=00`;
}

/**
 * Evaluates `search_all.do` item + `resourceinfo.do` payload and returns eligible
 * format URLs (checking both `newRateFormats` and `rateFormats` even when `newRateFormats`
 * is `[]` or lacks inline URLs) followed by the anonymous guest `listenSong.do` URL (without `userId`).
 */
export function buildMiguGuestPlaybackPlan(params: {
  searchItem: unknown;
  infoRoot: unknown;
  expectedDurationMs?: number;
}): MiguGuestPlanResult {
  const expectedDurationMs = params.expectedDurationMs ?? 0;
  const pre = precheckMiguSearchCandidate(params.searchItem, expectedDurationMs);
  if (!pre.ok) {
    return { ok: false, reason: pre.reason, candidates: [] };
  }
  const { copyrightId, contentId, searchDurationMs } = pre;

  const infoRoot = params.infoRoot;
  if (!isPlainObject(infoRoot)) {
    return { ok: false, reason: "invalid_info_root", candidates: [] };
  }
  if (
    infoRoot.success === false ||
    Boolean(infoRoot.error) ||
    !isSuccessResponseCode(infoRoot.code) ||
    !isSuccessResponseCode(infoRoot.returnCode) ||
    !isSuccessResponseCode(infoRoot.resultCode)
  ) {
    return { ok: false, reason: "error_response", candidates: [] };
  }

  if (!Array.isArray(infoRoot.resource) || infoRoot.resource.length === 0) {
    return { ok: false, reason: "empty_resource", candidates: [] };
  }
  const resObj = infoRoot.resource[0];
  if (!isPlainObject(resObj) || Object.keys(resObj).length === 0) {
    return { ok: false, reason: "empty_resource", candidates: [] };
  }

  if (resObj.copyrightId !== undefined && resObj.copyrightId !== null && String(resObj.copyrightId).trim() !== "") {
    const resCid = normalizeMiguId(resObj.copyrightId);
    if (!resCid || resCid !== copyrightId) {
      return { ok: false, reason: "copyright_id_conflict", candidates: [] };
    }
  }
  if (resObj.contentId !== undefined && resObj.contentId !== null && String(resObj.contentId).trim() !== "") {
    const resCnt = normalizeMiguId(resObj.contentId);
    if (!resCnt || resCnt !== contentId) {
      return { ok: false, reason: "content_id_conflict", candidates: [] };
    }
  }

  const resFlags = checkObjectRestrictionAndValidity(resObj);
  if (!resFlags.ok) {
    return { ok: false, reason: resFlags.reason, candidates: [] };
  }

  const resDur = parseStrictDurationFieldsMs(resObj);
  if (!resDur.valid) {
    return { ok: false, reason: "invalid_resource_duration", candidates: [] };
  }
  if (
    searchDurationMs > 0 &&
    resDur.durationMs > 0 &&
    Math.abs(resDur.durationMs - searchDurationMs) > MIGU_SEARCH_RESOURCE_CONFLICT_MS
  ) {
    return { ok: false, reason: "search_resource_duration_conflict", candidates: [] };
  }
  const resolvedDurationMs = resDur.durationMs > 0 ? resDur.durationMs : searchDurationMs;
  if (resolvedDurationMs <= 0) {
    return { ok: false, reason: "missing_duration", candidates: [] };
  }
  if (!isTargetDurationConsistent(expectedDurationMs, resolvedDurationMs)) {
    return { ok: false, reason: "target_duration_mismatch", candidates: [] };
  }

  if (resObj.newRateFormats !== undefined && resObj.newRateFormats !== null && !Array.isArray(resObj.newRateFormats)) {
    return { ok: false, reason: "invalid_newRateFormats", candidates: [] };
  }
  if (resObj.rateFormats !== undefined && resObj.rateFormats !== null && !Array.isArray(resObj.rateFormats)) {
    return { ok: false, reason: "invalid_rateFormats", candidates: [] };
  }

  const newFormats: unknown[] = Array.isArray(resObj.newRateFormats) ? resObj.newRateFormats : [];
  const oldFormats: unknown[] = Array.isArray(resObj.rateFormats) ? resObj.rateFormats : [];
  if (newFormats.length === 0 && oldFormats.length === 0) {
    return { ok: false, reason: "empty_formats", candidates: [] };
  }

  let pqSize = 0;
  let hqSize = 0;
  let validFormatEntryCount = 0;
  const formatCandidates: MiguGuestCandidateUrl[] = [];
  const seenUrls = new Set<string>();

  for (const list of [newFormats, oldFormats]) {
    for (let i = list.length - 1; i >= 0; i--) {
      const f = list[i];
      if (!isPlainObject(f)) {
        return { ok: false, reason: "invalid_format_item", candidates: [] };
      }
      const fmtType = String(f.formatType || "").trim().toUpperCase();
      const fileType = String(f.fileType || f.androidFileType || f.format || "").trim();
      let parsedSize = 0;
      for (const sizeKey of ["androidSize", "size", "iosSize"] as const) {
        const rawSize = f[sizeKey];
        if (rawSize === undefined || rawSize === null || rawSize === "") continue;
        if (typeof rawSize !== "number" && typeof rawSize !== "string") {
          return { ok: false, reason: "invalid_format_size", candidates: [] };
        }
        const n = Number(rawSize);
        if (!Number.isFinite(n) || n < 0) {
          return { ok: false, reason: "invalid_format_size", candidates: [] };
        }
        if (n > 0 && parsedSize === 0) parsedSize = Math.round(n);
      }
      if (fmtType === "PQ" && parsedSize > 0 && pqSize === 0) pqSize = parsedSize;
      if (fmtType === "HQ" && parsedSize > 0 && hqSize === 0) hqSize = parsedSize;

      const rawPath = String(f.androidUrl || f.url || "").trim();
      const finalUrl = rawPath ? rawPath.replace(/^ftp:\/\/[^/]+/i, "https://freetyst.nf.migu.cn") : "";
      const hasUsableInlineUrl = /^https?:\/\//i.test(finalUrl);
      if (hasUsableInlineUrl || fmtType.length > 0 || fileType.length > 0 || parsedSize > 0) {
        validFormatEntryCount++;
      }
      if (!hasUsableInlineUrl || seenUrls.has(finalUrl)) continue;
      seenUrls.add(finalUrl);
      formatCandidates.push({
        url: finalUrl,
        kind: "format",
        declaredFormatType: fmtType || "UNKNOWN",
        probeBitrateBps: MIGU_PROBE_BITRATE_FLOOR_BPS,
        reportedBitrateBps: inferFormatReportedBitrateBps(fmtType),
        expectedSize: parsedSize,
      });
    }
  }

  if (validFormatEntryCount === 0) {
    return { ok: false, reason: "empty_formats", candidates: [] };
  }

  const guestUrl = buildMiguGuestListenUrl(copyrightId, contentId);
  const candidates: MiguGuestCandidateUrl[] = [...formatCandidates];
  if (!seenUrls.has(guestUrl)) {
    candidates.push({
      url: guestUrl,
      kind: "guest_listen",
      declaredFormatType: "PQ",
      probeBitrateBps: MIGU_PROBE_BITRATE_FLOOR_BPS,
      reportedBitrateBps: MIGU_GUEST_DEFAULT_REPORTED_BITRATE_BPS,
      expectedSize: pqSize,
    });
  }

  return {
    ok: true,
    reason: "ok",
    copyrightId,
    contentId,
    resolvedDurationMs,
    pqSize,
    hqSize,
    candidates,
  };
}

/**
 * Derives realistic reported bitrate from probed `Content-Range` / `Content-Length` bytes
 * rather than trusting `toneFlag=HQ` as 320 kbps.
 */
export function resolveMeasuredMiguBitrateBps(params: {
  totalBytes: number | null;
  durationMs: number;
  pqSize?: number;
  hqSize?: number;
  fallbackBitrateBps?: number;
}): number {
  const { totalBytes, durationMs, pqSize = 0, hqSize = 0, fallbackBitrateBps = MIGU_GUEST_DEFAULT_REPORTED_BITRATE_BPS } = params;
  if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
    if (hqSize > 0 && Math.abs(totalBytes - hqSize) <= Math.max(4096, hqSize * 0.03)) {
      return 320_000;
    }
    if (pqSize > 0 && Math.abs(totalBytes - pqSize) <= Math.max(4096, pqSize * 0.03)) {
      return 128_000;
    }
    if (durationMs > 0) {
      const measuredBps = (totalBytes * 8 * 1000) / durationMs;
      if (measuredBps >= 700_000) return 999_000;
      if (measuredBps >= 280_000) return 320_000;
      if (measuredBps >= 170_000) return 192_000;
      if (measuredBps >= 96_000) return 128_000;
      return Math.max(64_000, Math.round(measuredBps / 1000) * 1000);
    }
  }
  return fallbackBitrateBps;
}
