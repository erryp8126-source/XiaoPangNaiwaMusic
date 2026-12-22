<template>
  <div class="play-bar" :class="{ 'dark-theme': isDarkMode }" ref="playBarRef">
    <div class="container">
      <!-- 顶部进度条和时间（支持鼠标点拖与键盘方向键/Home/End） -->
      <div class="top-section">
        <div
          class="progress-bar"
          :class="{ 'is-dragging': isDragging }"
          role="slider"
          tabindex="0"
          :aria-label="ariaLabels.progress"
          :aria-valuemin="0"
          :aria-valuemax="Math.max(0, Math.round(allTime))"
          :aria-valuenow="Math.round(displayTime)"
          :aria-valuetext="`${formatTime(displayTime)} / ${formatTime(allTime)}`"
          @mousedown="handleProgressMouseDown"
          @click.stop="handleProgressClick"
          @keydown="handleProgressKeyDown"
        >
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${progressPercentage}%` }"></div>
            <div class="progress-thumb" :style="{ left: `${progressPercentage}%` }"></div>
          </div>
        </div>

        <div class="time-display">
          <span class="current-time tabular-nums">{{ formatTime(displayTime) }}</span>
          <span class="total-time tabular-nums">{{ formatTime(allTime) }}</span>
        </div>
      </div>

      <!-- 主控制区域（中性玻璃 + 高对比单色主键） -->
      <div class="controls-section">
        <div class="left-controls">
          <button
            type="button"
            class="control-btn small-btn"
            :aria-label="ariaLabels.playMode"
            :title="playModeText"
            @click="togglePlayMode"
          >
            <i
              class="iconfont"
              :class="[playModeIcon, { 'intelligence-active': playMode === 3 }]"
              aria-hidden="true"
            ></i>
          </button>
        </div>

        <div class="center-controls">
          <button
            type="button"
            class="control-btn"
            :aria-label="ariaLabels.prev"
            :title="ariaLabels.prev"
            @click="handlePrev"
          >
            <i class="iconfont icon-prev" aria-hidden="true"></i>
          </button>

          <button
            type="button"
            class="control-btn play-btn"
            :aria-label="ariaLabels.playPause"
            :title="ariaLabels.playPause"
            @click="playMusicEvent"
          >
            <i
              v-if="playMusic?.playLoading || playerStore.isBuffering"
              class="ri-loader-4-line animate-spin"
              aria-hidden="true"
            ></i>
            <i
              v-else
              class="iconfont"
              :class="play ? 'icon-stop' : 'icon-play'"
              aria-hidden="true"
            ></i>
          </button>

          <button
            type="button"
            class="control-btn"
            :aria-label="ariaLabels.next"
            :title="ariaLabels.next"
            @click="handleNext"
          >
            <i class="iconfont icon-next" aria-hidden="true"></i>
          </button>
        </div>

        <div class="right-controls">
          <button
            type="button"
            class="control-btn small-btn"
            :aria-label="ariaLabels.playlist"
            :title="ariaLabels.playlist"
            @click="openPlayListDrawer"
          >
            <i class="iconfont icon-list" aria-hidden="true"></i>
          </button>
        </div>
      </div>

      <!-- 底部音量控制 -->
      <div class="bottom-section">
        <div class="spacer"></div>
        <div class="volume-control">
          <button
            type="button"
            class="volume-btn"
            :aria-label="ariaLabels.mute"
            :title="ariaLabels.mute"
            @click="mute"
          >
            <i class="iconfont" :class="getVolumeIcon" aria-hidden="true"></i>
          </button>
          <div class="volume-slider">
            <n-slider
              v-model:value="volumeSlider"
              :step="1"
              :tooltip="false"
              @wheel.prevent="handleVolumeWheel"
            ></n-slider>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

import { allTime, nowTime, playMusic, refreshLyricPosition } from '@/hooks/MusicHook';
import { usePlayMode } from '@/hooks/usePlayMode';
import { audioService } from '@/services/audioService';
import { usePlayerStore } from '@/store/modules/player';
import { secondToMinute } from '@/utils';
import {
  computeProgressSliderKeyAction,
  getDesktopPlayerAriaLabels,
  hasVolumeChanged,
  normalizePlayerVolume,
  resolveMuteToggleVolume,
  resolveWheelVolume
} from '@/utils/desktopPlayerPresentation';

const props = withDefaults(
  defineProps<{
    isDark: boolean;
  }>(),
  {
    isDark: false
  }
);

const playerStore = usePlayerStore();
const playBarRef = ref<HTMLElement | null>(null);

// 播放状态
const play = computed(() => playerStore.isPlay);

// 播放模式
const { playMode, playModeIcon, playModeText, togglePlayMode } = usePlayMode();

// 音量控制（统一读写 playerStore.volume / setVolume，与底栏及快捷键同源且尊重 0）
const currentVolume = computed(() => normalizePlayerVolume(playerStore.volume, 1));

const volumeSlider = computed({
  get: () => Math.round(currentVolume.value * 100),
  set: (value) => {
    const next = normalizePlayerVolume(value / 100, currentVolume.value);
    if (!hasVolumeChanged(currentVolume.value, next)) return;
    playerStore.setVolume(next);
  }
});

const getVolumeIcon = computed(() => {
  if (currentVolume.value === 0) return 'ri-volume-mute-line';
  if (currentVolume.value <= 0.5) return 'ri-volume-down-line';
  return 'ri-volume-up-line';
});

const ariaLabels = computed(() =>
  getDesktopPlayerAriaLabels({
    isPlaying: play.value,
    isFullScreen: false,
    isMuted: currentVolume.value === 0,
    playModeText: playModeText.value,
    songTitle: playMusic.value?.name
  })
);

// 静音切换
const mute = () => {
  const next = resolveMuteToggleVolume(currentVolume.value);
  if (hasVolumeChanged(currentVolume.value, next)) {
    playerStore.setVolume(next);
  }
};

// 鼠标滚轮调整音量
const handleVolumeWheel = (e: WheelEvent) => {
  const next = resolveWheelVolume(currentVolume.value, e.deltaY);
  if (hasVolumeChanged(currentVolume.value, next)) {
    playerStore.setVolume(next);
  }
};

// 播放控制
const handlePrev = () => playerStore.prevPlay();
const handleNext = () => playerStore.nextPlay();

const playMusicEvent = async () => {
  try {
    await playerStore.setPlay({ ...playMusic.value });
  } catch (error) {
    console.error('播放出错:', error);
    playerStore.nextPlay();
  }
};

// 进度条控制
const isDragging = ref(false);
const dragProgress = ref(0);

const progressPercentage = computed(() => {
  if (isDragging.value) {
    return dragProgress.value;
  }
  if (allTime.value <= 0) return 0;
  return Math.min(100, Math.max(0, (nowTime.value / allTime.value) * 100));
});

const displayTime = computed(() => {
  if (isDragging.value) {
    return (dragProgress.value / 100) * allTime.value;
  }
  return nowTime.value;
});

const calculateProgress = (clientX: number, element: HTMLElement): number => {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const percent = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return percent * 100;
};

const seekToTime = (targetTime: number) => {
  if (!Number.isFinite(allTime.value) || allTime.value <= 0) return;
  const clamped = Math.max(0, Math.min(allTime.value, targetTime));
  nowTime.value = clamped;
  refreshLyricPosition();
  audioService.seek(clamped);
};

const seekToProgress = (percentage: number) => {
  seekToTime((percentage / 100) * allTime.value);
};

const handleProgressMouseDown = (e: MouseEvent) => {
  if (e.button !== 0 || allTime.value <= 0) return;

  const target = e.currentTarget as HTMLElement;
  isDragging.value = true;
  dragProgress.value = calculateProgress(e.clientX, target);

  const handleMouseMove = (moveEvent: MouseEvent) => {
    if (isDragging.value) {
      dragProgress.value = calculateProgress(moveEvent.clientX, target);
    }
  };

  const handleMouseUp = () => {
    if (isDragging.value) {
      seekToProgress(dragProgress.value);
      isDragging.value = false;
    }
    document.removeEventListener('mousemove', handleMouseMove);
    document.removeEventListener('mouseup', handleMouseUp);
  };

  document.addEventListener('mousemove', handleMouseMove);
  document.addEventListener('mouseup', handleMouseUp);

  e.preventDefault();
};

const handleProgressClick = (e: MouseEvent) => {
  if (isDragging.value || allTime.value <= 0) return;
  const target = e.currentTarget as HTMLElement;
  seekToProgress(calculateProgress(e.clientX, target));
};

const handleProgressKeyDown = (e: KeyboardEvent) => {
  const targetTime = computeProgressSliderKeyAction(
    e.key,
    e.shiftKey,
    displayTime.value,
    allTime.value
  );
  if (targetTime === null) return;
  e.preventDefault();
  e.stopPropagation();
  seekToTime(targetTime);
};

const formatTime = (seconds: number) => secondToMinute(seconds);

const openPlayListDrawer = () => {
  playerStore.setPlayListDrawerVisible(true);
};

const isDarkMode = computed(() => props.isDark);
</script>

<style lang="scss" scoped>
.play-bar {
  @apply w-full;
  border-radius: 14px;

  // dark-theme 表示浅底深字（兼容 MusicFull 既有极性）
  &.dark-theme {
    --bar-ink: var(--text-color-active, #111827);
    --bar-muted: var(--text-color-primary, rgba(17, 24, 39, 0.68));
    --bar-track: var(--player-track-bg, rgba(15, 23, 42, 0.16));
    --bar-fill: var(--player-track-fill, #111827);
    --bar-thumb: var(--player-thumb-bg, #111827);
    --bar-hover: var(--player-glass-hover, rgba(15, 23, 42, 0.10));
    --bar-play-bg: var(--player-play-bg, rgba(15, 23, 42, 0.92));
    --bar-play-ink: var(--player-play-ink, #ffffff);
    --bar-focus: var(--player-focus-ring, rgba(15, 23, 42, 0.50));
  }

  &:not(.dark-theme) {
    --bar-ink: var(--text-color-active, #f8fafc);
    --bar-muted: var(--text-color-primary, rgba(248, 250, 252, 0.68));
    --bar-track: var(--player-track-bg, rgba(255, 255, 255, 0.22));
    --bar-fill: var(--player-track-fill, rgba(255, 255, 255, 0.94));
    --bar-thumb: var(--player-thumb-bg, #ffffff);
    --bar-hover: var(--player-glass-hover, rgba(255, 255, 255, 0.16));
    --bar-play-bg: var(--player-play-bg, rgba(255, 255, 255, 0.94));
    --bar-play-ink: var(--player-play-ink, #0f172a);
    --bar-focus: var(--player-focus-ring, rgba(255, 255, 255, 0.68));
  }
}

.container {
  @apply flex flex-col;
  gap: 6px;
}

.top-section {
  .progress-bar {
    @apply relative flex items-center cursor-pointer w-full rounded-full;
    height: 18px;
    user-select: none;

    &:focus-visible {
      outline: 2px solid var(--bar-focus);
      outline-offset: 2px;
    }

    .progress-track {
      @apply relative w-full h-[4px] rounded-full transition-all duration-150;
      background-color: var(--bar-track);
    }

    .progress-fill {
      @apply absolute top-0 left-0 h-full rounded-full;
      background: var(--bar-fill);
      transition: width 0.08s linear;
      pointer-events: none;
    }

    .progress-thumb {
      @apply absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full opacity-0;
      width: 12px;
      height: 12px;
      background: var(--bar-thumb);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
      transition: opacity 0.15s ease, transform 0.15s ease;
      pointer-events: none;
    }

    &:hover,
    &:focus-visible,
    &.is-dragging {
      .progress-track {
        height: 6px;
      }

      .progress-thumb {
        opacity: 1;
      }
    }

    &.is-dragging .progress-fill {
      transition: none;
    }
  }

  .time-display {
    @apply flex justify-between;
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.25;
    color: var(--bar-muted);
  }
}

.controls-section {
  @apply flex items-center justify-between;
  margin-top: 2px;

  .left-controls,
  .right-controls {
    @apply flex items-center;
  }

  .center-controls {
    @apply flex items-center justify-center;
    gap: 18px;
  }
}

.bottom-section {
  @apply flex items-center justify-end;
  margin-top: 2px;
}

.control-btn {
  @apply flex items-center justify-center rounded-full border-0 transition-all duration-150;
  color: var(--bar-ink);
  background: transparent;
  width: 36px;
  height: 36px;
  cursor: pointer;

  &:hover {
    background-color: var(--bar-hover);
  }

  &:active {
    transform: scale(0.94);
  }

  &:focus-visible {
    outline: 2px solid var(--bar-focus);
    outline-offset: 2px;
  }

  &.play-btn {
    background: var(--bar-play-bg);
    color: var(--bar-play-ink);
    width: 48px;
    height: 48px;
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.22);

    &:hover {
      transform: scale(1.04);
    }

    .iconfont,
    i {
      font-size: 20px;
      color: currentColor;
    }
  }

  &.small-btn {
    width: 34px;
    height: 34px;
    color: var(--bar-muted);

    &:hover {
      color: var(--bar-ink);
    }
  }

  .iconfont,
  i {
    font-size: 20px;
    color: currentColor;
  }
}

.volume-control {
  @apply flex items-center gap-2;
  color: var(--bar-muted);

  .volume-btn {
    @apply flex items-center justify-center rounded-full border-0 bg-transparent cursor-pointer;
    width: 28px;
    height: 28px;
    color: var(--bar-muted);
    transition: color 0.15s ease, background-color 0.15s ease;

    &:hover {
      color: var(--bar-ink);
      background-color: var(--bar-hover);
    }

    &:focus-visible {
      outline: 2px solid var(--bar-focus);
      outline-offset: 2px;
    }

    i {
      font-size: 16px;
      color: currentColor;
    }
  }

  .volume-slider {
    width: 96px;

    :deep(.n-slider) {
      --n-rail-height: 3px;
      --n-fill-color: var(--bar-fill);
      --n-rail-color: var(--bar-track);
      --n-handle-size: 11px;

      .n-slider-rail {
        @apply rounded-full;
      }

      .n-slider-rail__fill {
        background: var(--bar-fill);
      }

      .n-slider-handle {
        background: var(--bar-thumb);
        border: 1px solid var(--bar-focus);
        opacity: 0;
        transition: opacity 0.15s ease;
      }

      &:hover .n-slider-handle,
      &:focus-within .n-slider-handle {
        opacity: 1;
      }
    }
  }
}

.spacer {
  flex: 1;
}

.intelligence-active {
  color: #0ea5e9;
}
</style>
