import type { ILyric, ILyricText, IWordData } from '@/types/music';
import { parseLyrics as parseYrcLyrics } from '@/utils/yrcParser';

import {
  getEmptyLyric,
  type LyricSourceFormat,
  parseTtmlLyrics,
  TTML_MAX_TIME_MS
} from './ttmlParser';

export interface LyricCandidateInput {
  format: 'yrc' | 'lrc' | 'ttml';
  raw?: string | null;
  preParsed?: ILyric | null;
}

export interface LyricQualityReport {
  usable: boolean;
  effectiveLineCount: number;
  substantiveLineCount: number;
  timedLineCount: number;
  untimedLineCount: number;
  outOfBoundsCount: number;
  abnormalTimeCount: number;
  bodyCharCount: number;
  coverageSpanMs: number;
  genuineWordByWordRatio: number;
  hasGenuineWordByWord: boolean;
  score: number;
  reason?: string;
}

export interface SelectBestLyricOptions {
  songDurationMs?: number;
  existingLyric?: ILyric | null;
  domParserFactory?: () => DOMParser;
}

export interface SelectBestLyricResult {
  lyric: ILyric;
  selectedFormat: LyricSourceFormat;
  report: LyricQualityReport;
  candidates: Array<{ format: LyricSourceFormat; report: LyricQualityReport }>;
}

const CREDIT_ONLY_LINE_RE =
  /^\s*(?:作词|作曲|编曲|制作人?|词|曲|混音|母带|录音|和声|吉他|贝斯|鼓|弦乐|监制|出品|发行|OP|SP|Lyricist|Composer|Arranger|Producer)\s*[:：]/i;
const INSTRUMENTAL_LINE_RE = /纯音乐|instrumental|请欣赏|无歌词/i;

const FORMAT_TIE_RANK: Record<LyricSourceFormat, number> = {
  ttml: 3,
  yrc: 2,
  lrc: 1,
  plain: 0,
  none: -1
};

function isFiniteTime(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function isSubstantiveText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CREDIT_ONLY_LINE_RE.test(trimmed)) return false;
  return true;
}

function isGenuineWordByWordLine(line: ILyricText): boolean {
  const words = line.words;
  if (!words || words.length === 0) return false;

  let hasPositiveDuration = false;
  let prevStart = -Infinity;
  const distinctStarts = new Set<number>();

  for (const w of words) {
    if (!w || typeof w.text !== 'string' || !w.text.trim()) return false;
    if (!isFiniteTime(w.startTime) || !isFiniteTime(w.duration)) return false;
    if (w.startTime < 0 || w.duration < 0 || w.startTime > TTML_MAX_TIME_MS) return false;
    if (w.startTime + 50 < prevStart) return false;
    prevStart = w.startTime;
    if (w.duration > 0) hasPositiveDuration = true;
    distinctStarts.add(Math.round(w.startTime));
  }

  if (!hasPositiveDuration) return false;

  if (words.length === 1) {
    const compact = words[0].text.replace(/\s+/g, '');
    return compact.length <= 4;
  }

  return distinctStarts.size >= 2;
}

function computeMaxReasonableMs(songDurationMs: number): number | null {
  if (!Number.isFinite(songDurationMs) || songDurationMs <= 0) return null;
  return Math.max(songDurationMs + 15_000, Math.round(songDurationMs * 1.15));
}

function parseRawTextCandidate(raw: string | null | undefined): ILyric | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = parseYrcLyrics(raw);
  if (!parsed.success) return null;
  const lrcArray: ILyricText[] = [];
  const lrcTimeArray: number[] = [];
  for (const line of parsed.data.lyrics) {
    const hasWords = Boolean(line.words && line.words.length > 0);
    lrcArray.push({
      text: line.fullText,
      trText: '',
      ...(hasWords ? { words: line.words.map((w) => ({ ...w })) as IWordData[] } : {}),
      hasWordByWord: hasWords,
      startTime: line.startTime,
      duration: line.duration
    });
    lrcTimeArray.push(line.startTime / 1000);
  }
  return {
    lrcTimeArray,
    lrcArray,
    hasWordByWord: lrcArray.some((l) => Boolean(l.hasWordByWord && l.words?.length))
  };
}

function sanitizeAndEvaluate(
  rawLyric: ILyric | null,
  songDurationMs = 0
): { lyric: ILyric; report: LyricQualityReport } {
  const emptyReport: LyricQualityReport = {
    usable: false,
    effectiveLineCount: 0,
    substantiveLineCount: 0,
    timedLineCount: 0,
    untimedLineCount: 0,
    outOfBoundsCount: 0,
    abnormalTimeCount: 0,
    bodyCharCount: 0,
    coverageSpanMs: 0,
    genuineWordByWordRatio: 0,
    hasGenuineWordByWord: false,
    score: 0,
    reason: 'empty'
  };
  if (!rawLyric || !Array.isArray(rawLyric.lrcArray) || rawLyric.lrcArray.length === 0) {
    return { lyric: getEmptyLyric(), report: emptyReport };
  }

  const maxReasonableMs = computeMaxReasonableMs(songDurationMs);
  const keptLines: ILyricText[] = [];
  const keptTimesSec: number[] = [];
  let abnormalTimeCount = 0;
  let outOfBoundsCount = 0;
  let substantiveLineCount = 0;
  let timedLineCount = 0;
  let untimedLineCount = 0;
  let bodyCharCount = 0;
  let minStartMs = Infinity;
  let maxStartMs = -Infinity;
  let genuineWordLines = 0;
  let substantiveTimedLines = 0;
  let hasInstrumentalLine = false;

  for (let i = 0; i < rawLyric.lrcArray.length; i++) {
    const src = rawLyric.lrcArray[i];
    if (!src || typeof src.text !== 'string') continue;
    const text = src.text.trim();
    if (!text) continue;

    const rawStart = isFiniteTime(src.startTime)
      ? src.startTime
      : isFiniteTime(rawLyric.lrcTimeArray?.[i])
        ? Math.round(rawLyric.lrcTimeArray[i] * 1000)
        : -1;
    const rawDuration = isFiniteTime(src.duration) ? src.duration : 0;

    if (!isFiniteTime(rawStart) || rawStart < -1 || rawStart > TTML_MAX_TIME_MS || rawDuration < 0) {
      abnormalTimeCount += 1;
      continue;
    }

    const isTimed = rawStart >= 0;
    if (isTimed) {
      timedLineCount += 1;
      if (maxReasonableMs !== null && rawStart > maxReasonableMs) {
        outOfBoundsCount += 1;
      }
      if (rawStart < minStartMs) minStartMs = rawStart;
      if (rawStart > maxStartMs) maxStartMs = rawStart;
    } else {
      untimedLineCount += 1;
    }

    if (INSTRUMENTAL_LINE_RE.test(text)) {
      hasInstrumentalLine = true;
    }
    const substantive = isSubstantiveText(text);
    if (substantive) {
      substantiveLineCount += 1;
      bodyCharCount += text.replace(/\s+/g, '').length;
      if (isTimed) substantiveTimedLines += 1;
    }

    const lineCopy: ILyricText = {
      text,
      trText: typeof src.trText === 'string' ? src.trText : '',
      startTime: rawStart,
      duration: rawDuration,
      ...(src.words ? { words: src.words.map((w) => ({ ...w })) } : {}),
      hasWordByWord: Boolean(src.hasWordByWord && src.words && src.words.length > 0)
    };

    if (isTimed && lineCopy.hasWordByWord && isGenuineWordByWordLine(lineCopy)) {
      genuineWordLines += 1;
    } else if (lineCopy.hasWordByWord || lineCopy.words) {
      // 单行伪逐字暂标为非逐字，避免错误动画
      lineCopy.hasWordByWord = false;
      delete lineCopy.words;
    }

    keptLines.push(lineCopy);
    keptTimesSec.push(rawStart === -1 ? -1 : rawStart / 1000);
  }

  const totalObserved = keptLines.length + abnormalTimeCount;
  const effectiveLineCount = keptLines.length;
  const denomForWords = Math.max(1, substantiveTimedLines || timedLineCount);
  const genuineWordByWordRatio = timedLineCount > 0 ? genuineWordLines / denomForWords : 0;
  const hasGenuineWordByWord = genuineWordLines >= 1 && genuineWordByWordRatio >= 0.5;

  if (!hasGenuineWordByWord) {
    for (const line of keptLines) {
      line.hasWordByWord = false;
      delete line.words;
    }
  }

  let usable = effectiveLineCount > 0;
  let reason: string | undefined;

  if (!usable) {
    reason = abnormalTimeCount > 0 ? 'all-abnormal-times' : 'empty';
  } else if (totalObserved > 0 && abnormalTimeCount / totalObserved > 0.5) {
    usable = false;
    reason = 'excessive-abnormal-times';
  } else if (timedLineCount > 0 && outOfBoundsCount / timedLineCount > 0.5) {
    usable = false;
    reason = 'excessive-out-of-bounds';
  } else if (substantiveLineCount === 0 && !hasInstrumentalLine) {
    usable = false;
    reason = 'credits-only';
  }

  const coverageSpanMs =
    timedLineCount >= 2 && Number.isFinite(minStartMs) && Number.isFinite(maxStartMs)
      ? Math.max(0, maxStartMs - minStartMs)
      : 0;

  const timedRatio = effectiveLineCount > 0 ? timedLineCount / effectiveLineCount : 0;
  const outOfBoundsPenalty =
    timedLineCount > 0 ? (outOfBoundsCount / timedLineCount) * 80 : 0;
  const abnormalPenalty = totalObserved > 0 ? (abnormalTimeCount / totalObserved) * 60 : 0;
  const score = usable
    ? Math.max(
        0,
        substantiveLineCount * 4 +
          Math.min(120, bodyCharCount * 0.25) +
          timedRatio * 30 +
          (hasGenuineWordByWord ? 20 + genuineWordByWordRatio * 15 : 0) -
          outOfBoundsPenalty -
          abnormalPenalty
      )
    : 0;

  return {
    lyric: usable
      ? {
          lrcTimeArray: keptTimesSec,
          lrcArray: keptLines,
          hasWordByWord: hasGenuineWordByWord
        }
      : getEmptyLyric(),
    report: {
      usable,
      effectiveLineCount,
      substantiveLineCount,
      timedLineCount,
      untimedLineCount,
      outOfBoundsCount,
      abnormalTimeCount,
      bodyCharCount,
      coverageSpanMs,
      genuineWordByWordRatio,
      hasGenuineWordByWord,
      score,
      reason
    }
  };
}

/**
 * 评估单份已解析歌词的质量与可用性
 */
export function evaluateLyricQuality(lyric: ILyric, songDurationMs = 0): LyricQualityReport {
  return sanitizeAndEvaluate(lyric, songDurationMs).report;
}

function isBetterCandidate(
  a: { format: LyricSourceFormat; report: LyricQualityReport },
  b: { format: LyricSourceFormat; report: LyricQualityReport }
): boolean {
  const ra = a.report;
  const rb = b.report;
  if (ra.usable !== rb.usable) return ra.usable;
  if (!ra.usable) return false;

  const aTimed = ra.timedLineCount > 0;
  const bTimed = rb.timedLineCount > 0;
  if (aTimed !== bTimed) return aTimed;

  if (aTimed && bTimed) {
    const aClean = ra.outOfBoundsCount / ra.timedLineCount <= 0.15;
    const bClean = rb.outOfBoundsCount / rb.timedLineCount <= 0.15;
    if (aClean !== bClean) return aClean;
  }

  // 完整性显著压制（防止只剩几行的 YRC 覆盖正常完整的 LRC）
  if (rb.substantiveLineCount >= 4) {
    const aMuchShorter = ra.substantiveLineCount < rb.substantiveLineCount * 0.6;
    const aMuchLessText = ra.bodyCharCount < rb.bodyCharCount * 0.55;
    if (aMuchShorter || aMuchLessText) return false;
  }
  if (ra.substantiveLineCount >= 4) {
    const bMuchShorter = rb.substantiveLineCount < ra.substantiveLineCount * 0.6;
    const bMuchLessText = rb.bodyCharCount < ra.bodyCharCount * 0.55;
    if (bMuchShorter || bMuchLessText) return true;
  }

  // 完整性相当时，真实逐字优先于逐行
  if (ra.hasGenuineWordByWord !== rb.hasGenuineWordByWord) {
    return ra.hasGenuineWordByWord;
  }

  if (Math.abs(ra.score - rb.score) > 0.5) {
    return ra.score > rb.score;
  }

  return FORMAT_TIE_RANK[a.format] > FORMAT_TIE_RANK[b.format];
}

/**
 * 从 TTML / YRC / LRC 候选中优选最佳可用歌词，并保护已有可用歌词不被坏结果覆盖
 */
export function selectBestLyric(
  candidates: LyricCandidateInput[],
  options: SelectBestLyricOptions = {}
): SelectBestLyricResult {
  const songDurationMs = Number(options.songDurationMs) || 0;
  const evaluated: Array<{
    format: LyricSourceFormat;
    lyric: ILyric;
    report: LyricQualityReport;
  }> = [];

  for (const cand of candidates) {
    let parsed: ILyric | null = null;
    if (cand.preParsed) {
      parsed = cand.preParsed;
    } else if (cand.format === 'ttml') {
      const res = parseTtmlLyrics(cand.raw, { domParserFactory: options.domParserFactory });
      parsed = res.success ? res.lyric : null;
      if (!res.success) {
        evaluated.push({
          format: 'ttml',
          lyric: getEmptyLyric(),
          report: { ...sanitizeAndEvaluate(null, songDurationMs).report, reason: res.reason }
        });
        continue;
      }
    } else {
      parsed = parseRawTextCandidate(cand.raw);
    }

    const { lyric, report } = sanitizeAndEvaluate(parsed, songDurationMs);
    const actualFormat: LyricSourceFormat =
      report.usable && report.timedLineCount === 0 ? 'plain' : cand.format;
    evaluated.push({ format: actualFormat, lyric, report });
  }

  let best: { format: LyricSourceFormat; lyric: ILyric; report: LyricQualityReport } | null = null;
  for (const item of evaluated) {
    if (!item.report.usable) continue;
    if (!best || isBetterCandidate(item, best)) {
      best = item;
    }
  }

  // 已有可用歌词保护：新候选为空、不可用或完整性远低于既有歌词时保留既有歌词
  if (options.existingLyric && Array.isArray(options.existingLyric.lrcArray) && options.existingLyric.lrcArray.length > 0) {
    const existingEval = sanitizeAndEvaluate(options.existingLyric, songDurationMs);
    if (existingEval.report.usable) {
      const existingEntry = {
        format: (existingEval.report.timedLineCount === 0 ? 'plain' : 'lrc') as LyricSourceFormat,
        lyric: existingEval.lyric,
        report: existingEval.report
      };
      if (!best || !isBetterCandidate(best, existingEntry)) {
        best = existingEntry;
      }
    }
  }

  if (!best) {
    return {
      lyric: getEmptyLyric(),
      selectedFormat: 'none',
      report: sanitizeAndEvaluate(null, songDurationMs).report,
      candidates: evaluated.map((e) => ({ format: e.format, report: e.report }))
    };
  }

  return {
    lyric: best.lyric,
    selectedFormat: best.format,
    report: best.report,
    candidates: evaluated.map((e) => ({ format: e.format, report: e.report }))
  };
}

export const MAX_ALIGN_TRANSLATION_RAW_CHARS = 512 * 1024;
export const MAX_ALIGN_LYRIC_LINES = 2000;
export const MAX_ALIGN_TRANSLATION_LINES = 2000;
export const MAX_ALIGN_NEIGHBORS_PER_LINE = 6;
export const MAX_ALIGN_TOTAL_PAIRS = 12_000;

interface TimedTranslationEntry {
  index: number;
  timeSec: number;
  text: string;
}

function lowerBoundTimedTrans(arr: TimedTranslationEntry[], targetSec: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].timeSec < targetSec - 1e-6) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function alignTimedEntriesBounded(
  lyrics: ILyricText[],
  timesSec: number[],
  timedTrans: TimedTranslationEntry[],
  maxDiffSec: number
): ILyricText[] {
  const result = lyrics.map((item) => ({
    ...item,
    trText: typeof item?.trText === 'string' ? item.trText : ''
  }));
  if (timedTrans.length === 0 || result.length === 0) return result;

  const sortedTrans = [...timedTrans].sort((a, b) => {
    if (Math.abs(a.timeSec - b.timeSec) > 1e-6) return a.timeSec - b.timeSec;
    return a.index - b.index;
  });

  // 预先记录每个量化时间戳在 sortedTrans 中的起止范围，以便重复时间戳时 O(1) 定位
  const blockRanges = new Map<number, { start: number; end: number }>();
  for (let idx = 0; idx < sortedTrans.length; idx++) {
    const qKey = Math.round(sortedTrans[idx].timeSec * 1000);
    const existing = blockRanges.get(qKey);
    if (!existing) blockRanges.set(qKey, { start: idx, end: idx });
    else existing.end = idx;
  }

  const sameTimeCursor = new Map<number, number>();
  const pairs: Array<{ lyricIdx: number; transIdx: number; diff: number }> = [];
  const lineLimit = Math.min(result.length, MAX_ALIGN_LYRIC_LINES);
  const halfWindow = Math.max(1, Math.floor(MAX_ALIGN_NEIGHBORS_PER_LINE / 2));

  for (let i = 0; i < lineLimit && pairs.length < MAX_ALIGN_TOTAL_PAIRS; i++) {
    const line = result[i];
    if (!line || typeof line.text !== 'string' || !line.text.trim() || line.trText.trim()) continue;
    const lSec = timesSec[i];
    if (!isFiniteTime(lSec) || lSec < 0) continue;

    const qKey = Math.round(lSec * 1000);
    const block = blockRanges.get(qKey);
    let anchor: number;
    if (block) {
      const rank = sameTimeCursor.get(qKey) ?? 0;
      sameTimeCursor.set(qKey, rank + 1);
      anchor = Math.min(block.end, block.start + rank);
    } else {
      anchor = lowerBoundTimedTrans(sortedTrans, lSec);
    }

    const candidatesIdx = new Set<number>();
    const startIdx = Math.max(0, anchor - halfWindow);
    const endIdx = Math.min(sortedTrans.length - 1, anchor + halfWindow);
    for (let j = startIdx; j <= endIdx && candidatesIdx.size < MAX_ALIGN_NEIGHBORS_PER_LINE; j++) {
      candidatesIdx.add(j);
    }
    if (block && candidatesIdx.size < MAX_ALIGN_NEIGHBORS_PER_LINE) {
      const blockFirst = Math.max(block.start, anchor - 1);
      const blockLast = Math.min(block.end, anchor + 1);
      for (let j = blockFirst; j <= blockLast && candidatesIdx.size < MAX_ALIGN_NEIGHBORS_PER_LINE; j++) {
        candidatesIdx.add(j);
      }
    }

    for (const j of candidatesIdx) {
      if (pairs.length >= MAX_ALIGN_TOTAL_PAIRS) break;
      const diff = Math.abs(sortedTrans[j].timeSec - lSec);
      if (diff <= maxDiffSec) {
        pairs.push({ lyricIdx: i, transIdx: j, diff });
      }
    }
  }

  pairs.sort((a, b) => {
    if (Math.abs(a.diff - b.diff) > 1e-6) return a.diff - b.diff;
    if (a.lyricIdx !== b.lyricIdx) return a.lyricIdx - b.lyricIdx;
    return a.transIdx - b.transIdx;
  });

  const usedLyrics = new Set<number>();
  const usedTrans = new Set<number>();
  for (const p of pairs) {
    if (usedLyrics.has(p.lyricIdx) || usedTrans.has(p.transIdx)) continue;
    usedLyrics.add(p.lyricIdx);
    usedTrans.add(p.transIdx);
    result[p.lyricIdx].trText = sortedTrans[p.transIdx].text;
  }

  return result;
}

/**
 * 按邻近时间一对一贪心对齐翻译歌词（二分检索 + 有界近邻预算），避免重复时间戳爆炸、错位按索引配对和重复映射，同时保留已内嵌译文（如 TTML）
 */
export function alignLyricTranslations(
  lyrics: ILyricText[],
  timesSec: number[],
  rawTlyric: string | null | undefined,
  maxDiffSec = 2.0
): ILyricText[] {
  const normalized = lyrics.map((item) => ({
    ...item,
    trText: typeof item?.trText === 'string' ? item.trText : ''
  }));

  if (
    !rawTlyric ||
    typeof rawTlyric !== 'string' ||
    !rawTlyric.trim() ||
    rawTlyric.length > MAX_ALIGN_TRANSLATION_RAW_CHARS
  ) {
    return normalized;
  }

  const parsedTrans = parseRawTextCandidate(rawTlyric);
  if (!parsedTrans || parsedTrans.lrcArray.length === 0) {
    return normalized;
  }

  const timedTrans: TimedTranslationEntry[] = [];
  const transLimit = Math.min(parsedTrans.lrcArray.length, MAX_ALIGN_TRANSLATION_LINES);
  for (let t = 0; t < transLimit; t++) {
    const trLine = parsedTrans.lrcArray[t];
    const tSec = parsedTrans.lrcTimeArray[t];
    const text = typeof trLine?.text === 'string' ? trLine.text.trim() : '';
    if (!text || !isFiniteTime(tSec) || tSec < 0) continue;
    timedTrans.push({ index: t, timeSec: tSec, text });
  }

  return alignTimedEntriesBounded(normalized, timesSec, timedTrans, maxDiffSec);
}

/**
 * 将基础歌词（如原 LRC/YRC）中已有的译文按邻近时间一对一合并到新歌词（如 AMLL TTML），不覆盖已内嵌译文
 */
export function alignExistingLyricTranslations(
  lyrics: ILyricText[],
  timesSec: number[],
  sourceLyrics: ILyricText[],
  sourceTimesSec: number[],
  maxDiffSec = 2.0
): ILyricText[] {
  const normalized = lyrics.map((item) => ({
    ...item,
    trText: typeof item?.trText === 'string' ? item.trText : ''
  }));
  if (!Array.isArray(sourceLyrics) || sourceLyrics.length === 0) return normalized;

  const timedTrans: TimedTranslationEntry[] = [];
  const srcLimit = Math.min(sourceLyrics.length, MAX_ALIGN_TRANSLATION_LINES);
  for (let t = 0; t < srcLimit; t++) {
    const src = sourceLyrics[t];
    const text = typeof src?.trText === 'string' ? src.trText.trim() : '';
    const tSec = isFiniteTime(sourceTimesSec?.[t])
      ? sourceTimesSec[t]
      : isFiniteTime(src?.startTime)
        ? src.startTime / 1000
        : -1;
    if (!text || !isFiniteTime(tSec) || tSec < 0) continue;
    timedTrans.push({ index: t, timeSec: tSec, text });
  }

  return alignTimedEntriesBounded(normalized, timesSec, timedTrans, maxDiffSec);
}
