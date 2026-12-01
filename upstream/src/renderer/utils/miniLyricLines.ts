export interface MiniLyricWord {
  text: string;
  startTime: number;
  duration: number;
  space?: boolean;
}

export interface MiniLyricSourceLine {
  text: string;
  trText?: string;
  hasWordByWord?: boolean;
  words?: MiniLyricWord[];
}

export interface MiniLyricDisplayLine {
  key: string;
  role: 'current' | 'next' | 'translation';
  originalIndex: number;
  text: string;
  hasWordByWord: boolean;
  words?: MiniLyricWord[];
}

/**
 * 计算移动端黑胶/封面页两行迷你歌词：
 * - 主行（第 1 行）严格展示当前正在唱的 lrcArray[nowIndex]
 * - 次行（第 2 行）优先展示当前句翻译（当开启翻译且有译文时），否则展示下一句 lrcArray[nowIndex + 1]
 * - 绝不回退展示 nowIndex - 1
 */
export function getMobileMiniLyricLines(
  lrcArray: readonly MiniLyricSourceLine[],
  nowIndex: number,
  options?: { showTranslation?: boolean }
): MiniLyricDisplayLine[] {
  if (!Array.isArray(lrcArray) || lrcArray.length === 0) {
    return [];
  }

  const normalized = Number.isFinite(nowIndex) ? Math.trunc(nowIndex) : 0;
  const safeIndex = Math.max(0, Math.min(normalized, lrcArray.length - 1));
  const current = lrcArray[safeIndex];
  const result: MiniLyricDisplayLine[] = [
    {
      key: `current-${safeIndex}`,
      role: 'current',
      originalIndex: safeIndex,
      text: String(current?.text ?? ''),
      hasWordByWord: Boolean(
        current?.hasWordByWord && Array.isArray(current.words) && current.words.length > 0
      ),
      words: current?.words
    }
  ];

  const trimmedTranslation = options?.showTranslation
    ? String(current?.trText ?? '').trim()
    : '';
  if (trimmedTranslation) {
    result.push({
      key: `translation-${safeIndex}`,
      role: 'translation',
      originalIndex: safeIndex,
      text: trimmedTranslation,
      hasWordByWord: false
    });
  } else if (safeIndex + 1 < lrcArray.length) {
    const nextLine = lrcArray[safeIndex + 1];
    result.push({
      key: `next-${safeIndex + 1}`,
      role: 'next',
      originalIndex: safeIndex + 1,
      text: String(nextLine?.text ?? ''),
      hasWordByWord: false
    });
  }

  return result;
}
