import type { DynamicCoverPalette } from './coverColorExtractor';

export type MobilePlayerTheme = 'default' | 'dark' | 'light';
export type MobileCoverStyle = 'record' | 'square' | 'full';

export interface MobileBackdropOptions {
  theme: MobilePlayerTheme | string | undefined;
  dynamicBackgroundEnabled: boolean;
  palette: DynamicCoverPalette;
}

export interface MobilePlayerAriaState {
  isPlaying: boolean;
  isFavorite: boolean;
  playModeText: string;
  hasSleepTimer: boolean;
  sleepTimerText?: string;
  songTitle?: string;
}

export interface MobilePlayerAriaLabels {
  close: string;
  more: string;
  favorite: string;
  playPause: string;
  prev: string;
  next: string;
  playMode: string;
  playlist: string;
  miniLyrics: string;
}

const COVER_STYLE_ORDER: readonly MobileCoverStyle[] = ['record', 'square', 'full'];

/**
 * 循环切换手机全屏播放页封面样式：黑胶 -> 方形 -> 全幅 -> 黑胶
 */
export function getNextMobileCoverStyle(current: string | undefined): MobileCoverStyle {
  const idx = COVER_STYLE_ORDER.indexOf((current || 'record') as MobileCoverStyle);
  if (idx === -1) return 'record';
  return COVER_STYLE_ORDER[(idx + 1) % COVER_STYLE_ORDER.length];
}

/**
 * 计算手机沉浸播放页的中性通透背景与对比度 CSS 变量。
 * - 去掉固定大面积暖金/天蓝干扰光斑，由封面提取色柔和过渡背景
 * - 暗色与默认主题确保文字高对比；浅色主题与极浅封面使用中性浅雾遮罩与深色墨水
 */
export function buildMobileBackdropVars(options: MobileBackdropOptions): Record<string, string> {
  const isLight = options.theme === 'light';
  const { palette, dynamicBackgroundEnabled } = options;

  if (isLight) {
    return {
      '--dyn-primary': dynamicBackgroundEnabled ? palette.lightTintPrimaryCss : '#f3f5f8',
      '--dyn-secondary': dynamicBackgroundEnabled ? palette.lightTintSecondaryCss : '#e8edf3',
      '--dyn-accent-soft': dynamicBackgroundEnabled ? palette.lightTintSecondaryCss : '#e2e8f0',
      '--player-cover-opacity': dynamicBackgroundEnabled ? '0.24' : '0',
      '--player-scrim-top': 'rgba(248, 250, 252, 0.72)',
      '--player-scrim-mid': 'rgba(244, 247, 251, 0.78)',
      '--player-scrim-bottom': 'rgba(238, 242, 247, 0.94)',
      '--player-controls-fade': 'rgba(241, 245, 249, 0.88)',
      '--player-glass-bg': 'rgba(15, 23, 42, 0.06)',
      '--player-glass-border': 'rgba(15, 23, 42, 0.12)',
      '--player-glass-hover': 'rgba(15, 23, 42, 0.10)',
      '--player-play-bg': 'rgba(15, 23, 42, 0.90)',
      '--player-play-ink': '#ffffff',
      '--player-track-bg': 'rgba(15, 23, 42, 0.16)',
      '--player-track-fill': '#111827',
      '--player-thumb-bg': '#111827',
      '--player-bubble-bg': 'rgba(15, 23, 42, 0.92)',
      '--player-bubble-ink': '#f8fafc',
      '--player-focus-ring': 'rgba(15, 23, 42, 0.45)'
    };
  }

  return {
    '--dyn-primary': dynamicBackgroundEnabled ? palette.primaryCss : '#0f141e',
    '--dyn-secondary': dynamicBackgroundEnabled ? palette.secondaryCss : '#161e2c',
    '--dyn-accent-soft': dynamicBackgroundEnabled ? palette.orbPrimaryCss : 'rgba(148, 163, 184, 0.14)',
    '--player-cover-opacity': dynamicBackgroundEnabled ? '0.42' : '0',
    '--player-scrim-top': 'rgba(10, 14, 22, 0.48)',
    '--player-scrim-mid': 'rgba(10, 14, 22, 0.62)',
    '--player-scrim-bottom': 'rgba(8, 11, 18, 0.90)',
    '--player-controls-fade': 'rgba(8, 11, 18, 0.78)',
    '--player-glass-bg': 'rgba(255, 255, 255, 0.10)',
    '--player-glass-border': 'rgba(255, 255, 255, 0.16)',
    '--player-glass-hover': 'rgba(255, 255, 255, 0.16)',
    '--player-play-bg': 'rgba(255, 255, 255, 0.92)',
    '--player-play-ink': '#0f172a',
    '--player-track-bg': 'rgba(255, 255, 255, 0.22)',
    '--player-track-fill': 'rgba(255, 255, 255, 0.94)',
    '--player-thumb-bg': '#ffffff',
    '--player-bubble-bg': 'rgba(15, 23, 42, 0.92)',
    '--player-bubble-ink': '#f8fafc',
    '--player-focus-ring': 'rgba(255, 255, 255, 0.62)'
  };
}

/**
 * 为手机全屏播放页所有交互控件生成一致、清晰的中文无障碍标签。
 */
export function getMobilePlayerAriaLabels(state: MobilePlayerAriaState): MobilePlayerAriaLabels {
  const titleSuffix = state.songTitle?.trim() ? `：${state.songTitle.trim()}` : '';
  const timerSuffix =
    state.hasSleepTimer && state.sleepTimerText?.trim()
      ? `（定时 ${state.sleepTimerText.trim()}）`
      : '';
  const modeLabel = state.playModeText?.trim() ? `切换播放模式，当前${state.playModeText.trim()}` : '切换播放模式';

  return {
    close: '收起播放页',
    more: `更多播放设置与音源${timerSuffix}`,
    favorite: `${state.isFavorite ? '取消喜欢' : '喜欢当前歌曲'}${titleSuffix}`,
    playPause: state.isPlaying ? '暂停播放' : '开始播放',
    prev: '上一首',
    next: '下一首',
    playMode: modeLabel,
    playlist: '打开播放队列',
    miniLyrics: '展开全屏歌词'
  };
}

export interface LyricCenterScrollInput {
  containerTop: number;
  containerHeight: number;
  currentScrollTop: number;
  lineTop: number;
  lineHeight: number;
  maxScrollTop: number;
}

/**
 * 计算将当前歌词行（含译文）置于可视滚动容器正中的目标 scrollTop，并钳制在合法范围。
 */
export function computeCenteredLyricScrollTop(input: LyricCenterScrollInput): number {
  const safeMax = Math.max(0, Number.isFinite(input.maxScrollTop) ? input.maxScrollTop : 0);
  if (!Number.isFinite(input.containerHeight) || input.containerHeight <= 0) return 0;
  const raw =
    input.currentScrollTop +
    (input.lineTop - input.containerTop) -
    input.containerHeight / 2 +
    input.lineHeight / 2;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(safeMax, Math.round(raw)));
}

/**
 * 解析歌词滚动动画策略：首次打开/旋转/拖动/跳转或开启减少动态时即时定位，正常播放平滑跟随。
 */
export function resolveLyricScrollBehavior(input: {
  immediate: boolean;
  reducedMotion: boolean;
}): 'instant' | 'smooth' {
  return input.immediate || input.reducedMotion ? 'instant' : 'smooth';
}
