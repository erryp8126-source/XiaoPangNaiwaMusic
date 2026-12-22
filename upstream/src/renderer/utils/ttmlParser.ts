import type { ILyric, ILyricText, IWordData } from '@/types/music';

export const TTML_MAX_BYTES = 512 * 1024;
export const TTML_MAX_DEPTH = 32;
export const TTML_MAX_LINES = 2000;
export const TTML_MAX_WORDS_PER_LINE = 256;
export const TTML_MAX_TOTAL_CHARS = 120_000;
export const TTML_MAX_TIME_MS = 6 * 60 * 60 * 1000;
const TTML_MAX_ENTITY_REFS = 5000;

export type LyricSourceFormat = 'yrc' | 'lrc' | 'ttml' | 'plain' | 'none';

export interface UnifiedLyricParseResult {
  success: boolean;
  format: LyricSourceFormat;
  lyric: ILyric;
  reason?: string;
}

export interface ParseTtmlOptions {
  domParserFactory?: () => DOMParser;
  maxBytes?: number;
  maxDepth?: number;
  maxLines?: number;
  maxTotalChars?: number;
}

const EMPTY_LYRIC: ILyric = {
  lrcTimeArray: [],
  lrcArray: [],
  hasWordByWord: false
};

const DANGEROUS_ELEMENTS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'foreignobject',
  'link',
  'base'
]);

const TRANSLATION_ROLES = new Set(['x-translation', 'translation']);
const IGNORED_ROLES = new Set(['x-roman', 'roman', 'x-romaji', 'x-pinyin', 'x-bg', 'bg']);

const INVALID_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const FORBIDDEN_DECLARATION_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const FORBIDDEN_STYLESHEET_RE = /<\?\s*xml-stylesheet\b/i;
const ENTITY_REF_RE = /&[#a-zA-Z0-9]+;/g;
const DANGEROUS_URI_SCHEME_RE = /^\s*(?:javascript|vbscript|data):/i;
const EXTERNAL_URL_ATTRS = new Set(['href', 'src', 'xlink:href']);

const CLOCK_HMS_RE = /^(\d{1,3}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const CLOCK_MS_RE = /^(\d{1,4}):(\d{2})(?:\.(\d{1,6}))?$/;
const CLOCK_SEC_RE = /^(\d{1,6})(?:\.(\d{1,6}))?$/;
const OFFSET_TIME_RE = /^(\d+(?:\.\d+)?)(h|m|s|ms)$/i;

function emptyResult(reason: string): UnifiedLyricParseResult {
  return {
    success: false,
    format: 'ttml',
    lyric: { lrcTimeArray: [], lrcArray: [], hasWordByWord: false },
    reason
  };
}

function getUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

function getLocalName(node: Node): string {
  const anyNode = node as { localName?: string | null; nodeName?: string };
  const raw = anyNode.localName || anyNode.nodeName || '';
  const idx = raw.indexOf(':');
  return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase();
}

function getAttr(el: Element, ...names: string[]): string | null {
  const attrs = el.attributes;
  if (!attrs) return null;
  const targets = names.map((n) => n.toLowerCase());
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr) continue;
    const fullName = String(attr.name || '').toLowerCase();
    const colon = fullName.indexOf(':');
    const localName = colon >= 0 ? fullName.slice(colon + 1) : fullName;
    if (targets.includes(fullName) || targets.includes(localName)) {
      return attr.value ?? '';
    }
  }
  return null;
}

function getChildElements(node: Node): Element[] {
  const result: Element[] = [];
  const children = node.childNodes;
  if (!children) return result;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child && child.nodeType === 1) {
      result.push(child as Element);
    }
  }
  return result;
}

function parseFractionToMs(fraction: string | undefined): number {
  if (!fraction) return 0;
  const padded = (fraction + '000').slice(0, 3);
  const val = Number(padded);
  return Number.isFinite(val) && val >= 0 ? val : NaN;
}

/**
 * 解析 TTML 常用时间戳格式为毫秒数（支持 HH:MM:SS(.fff), MM:SS(.fff), SS(.fff), h/m/s/ms 偏移）
 */
export function parseTtmlTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || INVALID_CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith('-')) return null;

  let ms = NaN;
  let match: RegExpMatchArray | null;

  if ((match = trimmed.match(OFFSET_TIME_RE))) {
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(value) || value < 0) return null;
    if (unit === 'h') ms = value * 3_600_000;
    else if (unit === 'm') ms = value * 60_000;
    else if (unit === 's') ms = value * 1000;
    else if (unit === 'ms') ms = value;
  } else if ((match = trimmed.match(CLOCK_HMS_RE))) {
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const fracMs = parseFractionToMs(match[4]);
    if (minutes >= 60 || seconds >= 60 || !Number.isFinite(fracMs)) return null;
    ms = (hours * 3600 + minutes * 60 + seconds) * 1000 + fracMs;
  } else if ((match = trimmed.match(CLOCK_MS_RE))) {
    const minutes = Number(match[1]);
    const seconds = Number(match[2]);
    const fracMs = parseFractionToMs(match[3]);
    if (seconds >= 60 || !Number.isFinite(fracMs)) return null;
    ms = (minutes * 60 + seconds) * 1000 + fracMs;
  } else if ((match = trimmed.match(CLOCK_SEC_RE))) {
    const seconds = Number(match[1]);
    const fracMs = parseFractionToMs(match[2]);
    if (!Number.isFinite(fracMs)) return null;
    ms = seconds * 1000 + fracMs;
  } else {
    return null;
  }

  if (!Number.isFinite(ms) || ms < 0) return null;
  const rounded = Math.round(ms);
  return rounded >= 0 && rounded <= TTML_MAX_TIME_MS ? rounded : null;
}

function getElementRole(el: Element): string {
  const role = getAttr(el, 'ttm:role', 'role');
  return role ? role.trim().toLowerCase() : '';
}

function extractMainTextExcludingRoles(node: Node): string {
  let out = '';
  const children = node.childNodes;
  if (!children) return '';
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!child) continue;
    if (child.nodeType === 3 || child.nodeType === 4) {
      out += child.nodeValue || '';
    } else if (child.nodeType === 1) {
      const el = child as Element;
      const role = getElementRole(el);
      if (TRANSLATION_ROLES.has(role) || IGNORED_ROLES.has(role)) continue;
      if (getLocalName(el) === 'br') {
        out += ' ';
        continue;
      }
      out += extractMainTextExcludingRoles(el);
    }
  }
  return out;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function validateTreeSecurity(root: Element, maxDepth: number): string | null {
  const stack: Array<{ el: Element; depth: number }> = [{ el: root, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) {
      return 'xml-depth-exceeded';
    }
    const name = getLocalName(current.el);
    if (name === 'parsererror') {
      return 'xml-parse-error';
    }
    if (DANGEROUS_ELEMENTS.has(name)) {
      return 'unsafe-xml-element';
    }
    const attrs = current.el.attributes;
    if (attrs) {
      for (let i = 0; i < attrs.length; i++) {
        const attr = attrs[i];
        if (!attr) continue;
        const attrName = String(attr.name || '').toLowerCase();
        const colon = attrName.indexOf(':');
        const localAttr = colon >= 0 ? attrName.slice(colon + 1) : attrName;
        const attrVal = String(attr.value || '');
        if (/^on/i.test(localAttr)) {
          return 'unsafe-xml-attribute';
        }
        if (
          (EXTERNAL_URL_ATTRS.has(attrName) || EXTERNAL_URL_ATTRS.has(localAttr)) &&
          DANGEROUS_URI_SCHEME_RE.test(attrVal)
        ) {
          return 'unsafe-xml-uri';
        }
      }
    }
    const childEls = getChildElements(current.el);
    for (let i = childEls.length - 1; i >= 0; i--) {
      stack.push({ el: childEls[i], depth: current.depth + 1 });
    }
  }
  return null;
}

function extractHeadTranslations(root: Element): Map<string, string> {
  const map = new Map<string, string>();
  const langPriority = new Map<string, number>();

  const scoreLang = (lang: string): number => {
    const norm = lang.trim().toLowerCase();
    if (norm === 'zh-cn' || norm === 'zh-hans' || norm === 'zh-sg') return 3;
    if (norm === 'zh' || norm.startsWith('zh-')) return 2;
    return norm ? 1 : 0;
  };

  for (const head of getChildElements(root)) {
    if (getLocalName(head) !== 'head') continue;
    const queue: Element[] = [...getChildElements(head)];
    while (queue.length > 0) {
      const el = queue.shift()!;
      const local = getLocalName(el);
      if (local === 'translation') {
        const lang = getAttr(el, 'xml:lang', 'lang') || '';
        const priority = scoreLang(lang);
        for (const textEl of getChildElements(el)) {
          if (getLocalName(textEl) !== 'text') continue;
          const forKey = (getAttr(textEl, 'for') || '').trim();
          const tr = normalizeWhitespace(extractMainTextExcludingRoles(textEl));
          if (!forKey || !tr) continue;
          const prevPriority = langPriority.get(forKey);
          if (prevPriority === undefined || priority > prevPriority) {
            map.set(forKey, tr);
            langPriority.set(forKey, priority);
          }
        }
        continue;
      }
      queue.push(...getChildElements(el));
    }
  }
  return map;
}

function collectParagraphElements(root: Element): Element[] {
  const paragraphs: Element[] = [];
  for (const body of getChildElements(root)) {
    if (getLocalName(body) !== 'body') continue;
    const stack: Element[] = getChildElements(body).reverse();
    while (stack.length > 0) {
      const el = stack.pop()!;
      const name = getLocalName(el);
      if (name === 'p') {
        paragraphs.push(el);
        continue;
      }
      const children = getChildElements(el);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }
  return paragraphs;
}

function resolveTiming(
  el: Element
): { hasBegin: boolean; beginMs: number | null; durationMs: number | null; valid: boolean } {
  const rawBegin = getAttr(el, 'begin');
  const rawEnd = getAttr(el, 'end');
  const rawDur = getAttr(el, 'dur');

  const hasBegin = rawBegin !== null && rawBegin.trim() !== '';
  const beginMs = hasBegin ? parseTtmlTimestampMs(rawBegin) : null;
  if (hasBegin && beginMs === null) {
    return { hasBegin: true, beginMs: null, durationMs: null, valid: false };
  }

  let endMs: number | null = null;
  if (rawEnd !== null && rawEnd.trim() !== '') {
    endMs = parseTtmlTimestampMs(rawEnd);
    if (endMs === null) {
      return { hasBegin, beginMs, durationMs: null, valid: false };
    }
  }

  let durMs: number | null = null;
  if (rawDur !== null && rawDur.trim() !== '') {
    durMs = parseTtmlTimestampMs(rawDur);
    if (durMs === null) {
      return { hasBegin, beginMs, durationMs: null, valid: false };
    }
  }

  if (beginMs !== null && endMs !== null && endMs < beginMs) {
    return { hasBegin, beginMs, durationMs: null, valid: false };
  }

  const computedDuration =
    beginMs !== null && endMs !== null ? endMs - beginMs : durMs !== null ? durMs : null;

  return { hasBegin, beginMs, durationMs: computedDuration, valid: true };
}

function parseParagraph(
  pEl: Element,
  headTranslations: Map<string, string>
): { line: ILyricText | null; charCount: number; invalidTime: boolean } {
  const lineTiming = resolveTiming(pEl);
  if (!lineTiming.valid) {
    return { line: null, charCount: 0, invalidTime: true };
  }

  const inlineTranslations: string[] = [];
  const words: IWordData[] = [];
  let sawSpanElement = false;
  let pendingLeadingSpace = false;

  const childNodes = pEl.childNodes;
  if (childNodes) {
    for (let i = 0; i < childNodes.length; i++) {
      const node = childNodes[i];
      if (!node) continue;
      if (node.nodeType === 3 || node.nodeType === 4) {
        const textVal = node.nodeValue || '';
        if (/\s/.test(textVal)) {
          if (words.length > 0 && textVal.trim() === '') {
            words[words.length - 1] = { ...words[words.length - 1], space: true };
          } else if (textVal.startsWith(' ') || textVal.startsWith('\t')) {
            if (words.length > 0) {
              words[words.length - 1] = { ...words[words.length - 1], space: true };
            }
          }
          if (textVal.endsWith(' ') || textVal.endsWith('\t')) {
            pendingLeadingSpace = true;
          }
        }
        continue;
      }
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      const local = getLocalName(el);
      const role = getElementRole(el);

      if (TRANSLATION_ROLES.has(role)) {
        const tr = normalizeWhitespace(extractMainTextExcludingRoles(el));
        if (tr) inlineTranslations.push(tr);
        continue;
      }
      if (IGNORED_ROLES.has(role)) {
        continue;
      }
      if (local !== 'span') continue;

      sawSpanElement = true;
      const spanTiming = resolveTiming(el);
      if (!spanTiming.valid) {
        return { line: null, charCount: 0, invalidTime: true };
      }

      const rawWord = extractMainTextExcludingRoles(el).replace(/[\r\n\t]+/g, ' ');
      const trimmedWord = rawWord.trim();
      if (!trimmedWord) {
        if (rawWord.length > 0 && words.length > 0) {
          words[words.length - 1] = { ...words[words.length - 1], space: true };
        }
        continue;
      }

      const hasLeadingSpace = /^\s/.test(rawWord) || pendingLeadingSpace;
      const hasTrailingSpace = /\s$/.test(rawWord);
      pendingLeadingSpace = false;

      if (hasLeadingSpace && words.length > 0) {
        words[words.length - 1] = { ...words[words.length - 1], space: true };
      }

      if (spanTiming.beginMs !== null && words.length < TTML_MAX_WORDS_PER_LINE) {
        words.push({
          text: trimmedWord,
          startTime: spanTiming.beginMs,
          duration: Math.max(0, spanTiming.durationMs ?? 0),
          space: hasTrailingSpace
        });
      }
    }
  }

  let startTime = lineTiming.beginMs;
  let duration = lineTiming.durationMs;

  if (startTime === null) {
    if (words.length > 0) {
      startTime = Math.min(...words.map((w) => w.startTime));
    } else {
      return { line: null, charCount: 0, invalidTime: false };
    }
  }

  const hasWordByWord = words.length > 0;
  let mainText = '';
  let finalWords: IWordData[] | undefined;

  if (hasWordByWord) {
    const cleanedWords = words.map((w, idx) => ({
      ...w,
      space: idx < words.length - 1 ? Boolean(w.space) : false
    }));
    finalWords = cleanedWords;
    mainText = cleanedWords
      .map((w, idx) => (w.space && idx < cleanedWords.length - 1 ? `${w.text} ` : w.text))
      .join('')
      .trim();

    if (duration === null) {
      const lastEnd = Math.max(...cleanedWords.map((w) => w.startTime + Math.max(0, w.duration)));
      duration = Math.max(0, lastEnd - startTime);
    }
  } else {
    mainText = normalizeWhitespace(extractMainTextExcludingRoles(pEl));
    if (!mainText && sawSpanElement) {
      return { line: null, charCount: 0, invalidTime: false };
    }
  }

  if (!mainText) {
    return { line: null, charCount: 0, invalidTime: false };
  }

  const lineKey = (getAttr(pEl, 'itunes:key', 'key', 'xml:id', 'id') || '').trim();
  const trText =
    inlineTranslations.length > 0
      ? inlineTranslations.join(' / ')
      : lineKey
        ? headTranslations.get(lineKey) || ''
        : '';

  const lineObj: ILyricText = {
    text: mainText,
    trText,
    ...(finalWords ? { words: finalWords, hasWordByWord: true } : { hasWordByWord: false }),
    startTime,
    duration: Math.max(0, duration ?? 0)
  };

  return {
    line: lineObj,
    charCount: mainText.length + trText.length,
    invalidTime: false
  };
}

/**
 * 安全解析 AMLL 常用 TTML 歌词子集为项目统一的 ILyric 结构。
 * - 拒绝 DTD/ENTITY/样式表声明、危险元素、事件属性与 javascript:/data: URI
 * - 限制体积、嵌套深度、行数与总字数，不执行脚本，不发起任何外部请求
 */
export function parseTtmlLyrics(
  rawInput: string | null | undefined,
  options: ParseTtmlOptions = {}
): UnifiedLyricParseResult {
  if (typeof rawInput !== 'string') return emptyResult('invalid-input');
  const raw = rawInput.replace(/^\uFEFF/, '');
  if (!raw.trim()) return emptyResult('empty-input');

  const maxBytes = options.maxBytes ?? TTML_MAX_BYTES;
  const maxDepth = options.maxDepth ?? TTML_MAX_DEPTH;
  const maxLines = options.maxLines ?? TTML_MAX_LINES;
  const maxTotalChars = options.maxTotalChars ?? TTML_MAX_TOTAL_CHARS;

  if (getUtf8ByteLength(raw) > maxBytes) return emptyResult('size-limit-exceeded');
  if (INVALID_CONTROL_CHAR_RE.test(raw)) return emptyResult('invalid-control-char');
  if (FORBIDDEN_DECLARATION_RE.test(raw)) return emptyResult('forbidden-xml-declaration');
  if (FORBIDDEN_STYLESHEET_RE.test(raw)) return emptyResult('forbidden-xml-stylesheet');

  const entityMatches = raw.match(ENTITY_REF_RE);
  if (entityMatches && entityMatches.length > TTML_MAX_ENTITY_REFS) {
    return emptyResult('entity-expansion-limit');
  }

  let doc: Document;
  try {
    const parser =
      options.domParserFactory?.() ??
      (typeof globalThis.DOMParser === 'function' ? new globalThis.DOMParser() : null);
    if (!parser) {
      return emptyResult('dom-parser-unavailable');
    }
    doc = parser.parseFromString(raw, 'application/xml');
  } catch {
    return emptyResult('xml-parse-error');
  }

  const root = doc?.documentElement;
  if (!root) return emptyResult('xml-parse-error');
  if (getLocalName(root) !== 'tt') return emptyResult('invalid-ttml-root');

  const securityErr = validateTreeSecurity(root, maxDepth);
  if (securityErr) return emptyResult(securityErr);

  const headTranslations = extractHeadTranslations(root);
  const paragraphs = collectParagraphElements(root);
  if (paragraphs.length > maxLines) return emptyResult('line-limit-exceeded');

  const lyrics: ILyricText[] = [];
  let totalChars = 0;

  for (const pEl of paragraphs) {
    const parsed = parseParagraph(pEl, headTranslations);
    if (parsed.invalidTime) return emptyResult('invalid-timestamp');
    if (!parsed.line) continue;
    totalChars += parsed.charCount;
    if (totalChars > maxTotalChars) return emptyResult('char-limit-exceeded');
    lyrics.push(parsed.line);
  }

  if (lyrics.length === 0) return emptyResult('empty-ttml');

  // 稳定按 startTime 排序
  const indexed = lyrics.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) => {
    const ta = a.item.startTime ?? -1;
    const tb = b.item.startTime ?? -1;
    if (ta !== tb) return ta - tb;
    return a.idx - b.idx;
  });

  const sortedLyrics = indexed.map((e) => e.item);
  for (let i = 0; i < sortedLyrics.length; i++) {
    const cur = sortedLyrics[i];
    if ((cur.duration ?? 0) > 0) continue;
    const curStart = cur.startTime ?? 0;
    if (i < sortedLyrics.length - 1) {
      const nextStart = sortedLyrics[i + 1].startTime ?? curStart;
      cur.duration = Math.max(0, nextStart - curStart);
    } else {
      cur.duration = 3000;
    }
  }

  const lrcTimeArray = sortedLyrics.map((line) => (line.startTime ?? 0) / 1000);
  const hasWordByWord = sortedLyrics.some(
    (line) => Boolean(line.hasWordByWord && line.words && line.words.length > 0)
  );

  return {
    success: true,
    format: 'ttml',
    lyric: {
      lrcTimeArray,
      lrcArray: sortedLyrics,
      hasWordByWord
    }
  };
}

export function getEmptyLyric(): ILyric {
  return {
    lrcTimeArray: [...EMPTY_LYRIC.lrcTimeArray],
    lrcArray: [],
    hasWordByWord: false
  };
}
