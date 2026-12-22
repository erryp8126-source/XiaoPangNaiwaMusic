import type { DynamicCoverPalette } from './coverColorExtractor';

export interface DesktopBackdropOptions {
  theme?: string;
  dynamicBackgroundEnabled: boolean;
  useCustomBackground: boolean;
  isLightSurface: boolean;
  palette: DynamicCoverPalette;
}

export interface DesktopPlayerAriaState {
  isPlaying: boolean;
  isFullScreen: boolean;
  isMuted: boolean;
  playModeText?: string;
  songTitle?: string;
}

export interface DesktopPlayerAriaLabels {
  close: string;
  settings: string;
  fullscreen: string;
  playPause: string;
  prev: string;
  next: string;
  playMode: string;
  playlist: string;
  mute: string;
  progress: string;
}

/**
 * 替换歌词渐变色：必须先替换 8 位带透明度的 #ffffff8a，再替换 #ffffff，
 * 避免 #ffffff8a 被先局部替换导致颜色语法损坏。
 */
export function applyLyricGradientColors(
  backgroundImage: string,
  activeColor: string,
  primaryColor: string
): string {
  if (!backgroundImage) return '';
  return backgroundImage
    .replace(/#ffffff8a/gi, primaryColor)
    .replace(/#ffffff/gi, activeColor);
}

/**
 * 生成限定在桌面全屏播放页 #drawer-target 作用域内的中性玻璃与对比度 CSS 变量。
 * 不写入 document.documentElement，避免污染首页、歌单与设置等页面。
 */
export function buildDesktopBackdropVars(
  options: DesktopBackdropOptions
): Record<string, string> {
  const { isLightSurface, dynamicBackgroundEnabled, palette, useCustomBackground } = options;
  const showDynamic = dynamicBackgroundEnabled && !useCustomBackground;

  if (isLightSurface) {
    return {
      '--dyn-primary': showDynamic ? palette.lightTintPrimaryCss : '#f3f5f8',
      '--dyn-secondary': showDynamic ? palette.lightTintSecondaryCss : '#e8edf3',
      '--dyn-accent-soft': showDynamic ? palette.lightTintSecondaryCss : '#e2e8f0',
      '--player-cover-opacity': showDynamic ? '0.22' : '0',
      '--player-scrim-top': 'rgba(248, 250, 252, 0.72)',
      '--player-scrim-mid': 'rgba(244, 247, 251, 0.78)',
      '--player-scrim-bottom': 'rgba(238, 242, 247, 0.94)',
      '--player-glass-bg': 'rgba(15, 23, 42, 0.06)',
      '--player-glass-border': 'rgba(15, 23, 42, 0.12)',
      '--player-glass-hover': 'rgba(15, 23, 42, 0.11)',
      '--player-play-bg': 'rgba(15, 23, 42, 0.92)',
      '--player-play-ink': '#ffffff',
      '--player-track-bg': 'rgba(15, 23, 42, 0.16)',
      '--player-track-fill': '#111827',
      '--player-thumb-bg': '#111827',
      '--player-focus-ring': 'rgba(15, 23, 42, 0.50)',
      '--text-color-active': '#111827',
      '--text-color-primary': 'rgba(17, 24, 39, 0.68)',
      '--hover-bg-color': 'rgba(15, 23, 42, 0.06)'
    };
  }

  return {
    '--dyn-primary': showDynamic ? palette.primaryCss : '#0f141e',
    '--dyn-secondary': showDynamic ? palette.secondaryCss : '#161e2c',
    '--dyn-accent-soft': showDynamic ? palette.orbPrimaryCss : 'rgba(148, 163, 184, 0.14)',
    '--player-cover-opacity': showDynamic ? '0.40' : '0',
    '--player-scrim-top': 'rgba(10, 14, 22, 0.50)',
    '--player-scrim-mid': 'rgba(10, 14, 22, 0.64)',
    '--player-scrim-bottom': 'rgba(8, 11, 18, 0.90)',
    '--player-glass-bg': 'rgba(255, 255, 255, 0.10)',
    '--player-glass-border': 'rgba(255, 255, 255, 0.16)',
    '--player-glass-hover': 'rgba(255, 255, 255, 0.16)',
    '--player-play-bg': 'rgba(255, 255, 255, 0.94)',
    '--player-play-ink': '#0f172a',
    '--player-track-bg': 'rgba(255, 255, 255, 0.22)',
    '--player-track-fill': 'rgba(255, 255, 255, 0.94)',
    '--player-thumb-bg': '#ffffff',
    '--player-focus-ring': 'rgba(255, 255, 255, 0.68)',
    '--text-color-active': '#f8fafc',
    '--text-color-primary': 'rgba(248, 250, 252, 0.68)',
    '--hover-bg-color': 'rgba(255, 255, 255, 0.08)'
  };
}

/**
 * 计算桌面进度条的键盘跳转目标时间（秒）。
 * 不拦截 Space 或普通文本键，避免与全局快捷键或输入框冲突。
 */
export function computeProgressSliderKeyAction(
  key: string,
  shiftKey: boolean,
  currentSec: number,
  durationSec: number
): number | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const safeCurrent = Number.isFinite(currentSec) ? currentSec : 0;
  const step = shiftKey ? 15 : 5;
  const clamp = (val: number) => Math.max(0, Math.min(durationSec, val));

  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      return clamp(safeCurrent - step);
    case 'ArrowRight':
    case 'ArrowUp':
      return clamp(safeCurrent + step);
    case 'PageDown':
      return clamp(safeCurrent - 15);
    case 'PageUp':
      return clamp(safeCurrent + 15);
    case 'Home':
      return 0;
    case 'End':
      return Math.max(0, durationSec - 1);
    default:
      return null;
  }
}

/**
 * 判断焦点元素是否已自行消费 Space 键或处于文本编辑态，
 * 以便播放页拦截 Space keyup 冒泡，避免与 MusicHook 全局 document.onkeyup 重复触发。
 */
export function isInteractiveControlForSpace(
  tagName: string | undefined,
  role?: string | null,
  isContentEditable?: boolean
): boolean {
  if (isContentEditable) return true;
  const tag = (tagName || '').toUpperCase();
  if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  const normalizedRole = (role || '').toLowerCase();
  return normalizedRole === 'button' || normalizedRole === 'link' || normalizedRole === 'slider';
}

/**
 * 为桌面全屏播放页生成一致、清晰的中文无障碍标签。
 */
export function getDesktopPlayerAriaLabels(
  state: DesktopPlayerAriaState
): DesktopPlayerAriaLabels {
  const modeLabel = state.playModeText?.trim()
    ? `切换播放模式，当前${state.playModeText.trim()}`
    : '切换播放模式';
  const titleSuffix = state.songTitle?.trim() ? `：${state.songTitle.trim()}` : '';

  return {
    close: '收起全屏播放页',
    settings: '播放页外观与歌词设置',
    fullscreen: state.isFullScreen ? '退出全屏' : '进入全屏',
    playPause: `${state.isPlaying ? '暂停播放' : '开始播放'}${titleSuffix}`,
    prev: '上一首',
    next: '下一首',
    playMode: modeLabel,
    playlist: '打开播放队列',
    mute: state.isMuted ? '取消静音' : '静音',
    progress: '播放进度'
  };
}

/**
 * 归一化播放器线性音量（严格尊重 0，避免 0 被 falsy 回退为 1）。
 */
export function normalizePlayerVolume(value: unknown, fallback = 1): number {
  const safeFallback = Math.max(0, Math.min(1, Number.isFinite(fallback) ? fallback : 1));
  if (value === null || value === undefined) return safeFallback;
  if (typeof value === 'string' && value.trim() === '') return safeFallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return safeFallback;
  return Math.max(0, Math.min(1, numeric));
}

/**
 * 仅在音量产生实质变化时触发写入，避免打开全屏或边界滚轮时重复调用原生音量接口。
 */
export function hasVolumeChanged(current: number, next: number): boolean {
  return Math.abs(normalizePlayerVolume(current) - normalizePlayerVolume(next)) >= 1e-4;
}

/**
 * 桌面静音切换目标值：当前为 0 时恢复到 0.3，否则静音为 0。
 */
export function resolveMuteToggleVolume(current: number): number {
  return normalizePlayerVolume(current) === 0 ? 0.3 : 0;
}

/**
 * 滚轮微调音量（每格 5%，钳制在 [0, 1]）。
 */
export function resolveWheelVolume(current: number, deltaY: number): number {
  const currentPercent = Math.round(normalizePlayerVolume(current) * 100);
  const delta = deltaY < 0 ? 5 : -5;
  const nextPercent = Math.min(100, Math.max(0, currentPercent + delta));
  return Number((nextPercent / 100).toFixed(2));
}
