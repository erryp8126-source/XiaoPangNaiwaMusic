<template>
  <n-drawer
    v-model:show="isVisible"
    height="100%"
    placement="bottom"
    :style="drawerBaseStyle"
    :to="`#layout-main`"
    :z-index="9998"
  >
    <!-- 背景层（用于自定义图片背景模式） -->
    <div
      v-if="
        config.useCustomBackground && config.backgroundMode === 'image' && config.backgroundImage
      "
      class="background-layer"
      :style="backgroundImageStyle"
    ></div>

    <div
      id="drawer-target"
      ref="drawerTargetRef"
      :class="[
        config.theme,
        {
          'is-light-surface': isLightSurface,
          'reduced-motion': settingsStore.effectiveReducedMotion,
          'has-bottom-playbar': !config.hidePlayBar
        }
      ]"
      :style="drawerTargetVars"
      class="relative z-10"
      @keyup="handleDrawerKeyUp"
    >
      <!-- 封面主导中性通透背景（尊重自定义背景、减少动态与省电模式） -->
      <div
        v-if="!config.useCustomBackground"
        class="desktop-backdrop"
        :class="{ 'dynamic-disabled': !dynamicBackgroundEnabled }"
        aria-hidden="true"
      >
        <div
          v-if="coverRawUrl && dynamicBackgroundEnabled"
          class="backdrop-cover-layer"
          :style="{ backgroundImage: `url(${getImgUrl(coverRawUrl, '300y300')})` }"
        ></div>
        <div class="backdrop-base-glow"></div>
        <div v-if="dynamicBackgroundEnabled" class="backdrop-ambient-wash"></div>
        <div class="backdrop-scrim"></div>
      </div>

      <!-- 左侧关闭按钮 -->
      <div
        class="control-left"
        :class="{ 'pure-mode': config.pureModeEnabled }"
      >
        <button
          type="button"
          class="control-btn control-btn-close"
          :aria-label="ariaLabels.close"
          :title="ariaLabels.close"
          @click="closeMusicFull"
        >
          <i class="ri-arrow-down-s-line" aria-hidden="true"></i>
        </button>
      </div>

      <!-- 右侧功能按钮组 -->
      <div
        class="control-right"
        :class="{ 'pure-mode': config.pureModeEnabled }"
      >
        <n-popover
          trigger="click"
          placement="bottom-end"
          raw
          :to="drawerTargetRef || '#drawer-target'"
        >
          <template #trigger>
            <button
              type="button"
              class="control-btn control-btn-settings"
              :aria-label="ariaLabels.settings"
              :title="ariaLabels.settings"
            >
              <i class="ri-settings-3-line" aria-hidden="true"></i>
            </button>
          </template>
          <lyric-settings ref="lyricSettingsRef" />
        </n-popover>

        <button
          type="button"
          class="control-btn control-btn-fullscreen"
          :aria-label="ariaLabels.fullscreen"
          :title="ariaLabels.fullscreen"
          @click="toggleFullScreen"
        >
          <i
            :class="isFullScreen ? 'ri-fullscreen-exit-line' : 'ri-fullscreen-line'"
            aria-hidden="true"
          ></i>
        </button>
      </div>

      <div
        class="content-wrapper"
        :class="{
          'single-column': config.hideCover || config.hideLyrics
        }"
        :style="{ width: `${config.contentWidth}%` }"
      >
        <!-- 左侧：大封面 + 曲名/歌手 + 进度与播控 -->
        <div
          v-if="!config.hideCover"
          class="left-side"
          :class="{ 'only-cover': config.hideLyrics }"
        >
          <div class="img-container">
            <cover3-d
              ref="PicImgRef"
              :src="getImgUrl(playMusic?.picUrl, '500y500')"
              :loading="playMusic?.playLoading"
              :disabled="settingsStore.effectiveReducedMotion"
              :max-tilt="10"
              :scale="1.02"
              :shine-intensity="0.2"
            />
          </div>
          <div class="music-info">
            <div class="music-content-name" :title="playMusic.name">
              <n-ellipsis
                line-clamp="2"
                :tooltip="{
                  contentStyle: { maxWidth: '560px' },
                  zIndex: 100030
                }"
              >
                {{ playMusic.name }}
              </n-ellipsis>
            </div>
            <div class="music-content-singer">
              <n-ellipsis
                class="text-ellipsis"
                line-clamp="2"
                :tooltip="{
                  contentStyle: { maxWidth: '560px' },
                  zIndex: 100030
                }"
              >
                <span
                  v-for="(item, index) in artistList"
                  :key="index"
                  class="artist-link"
                  @click="handleArtistClick(item.id)"
                >
                  {{ item.name }}{{ index < artistList.length - 1 ? ' / ' : '' }}
                </span>
              </n-ellipsis>
            </div>
            <div class="notice-slot">
              <playback-unavailable-notice variant="immersive" />
            </div>
            <simple-play-bar
              v-if="!config.hideMiniPlayBar"
              class="desktop-simple-bar"
              :pure-mode-enabled="config.pureModeEnabled"
              :isDark="isLightSurface"
            />
          </div>
        </div>

        <!-- 右侧：歌词区域 -->
        <div
          class="right-side"
          :class="{
            center: config.centerLyrics,
            hide: config.hideLyrics,
            'full-width': config.hideCover
          }"
        >
          <!-- 隐藏封面时固定在歌词区顶部，避免滚动时曲名与播控滚出视口 -->
          <div
            v-if="config.hideCover"
            class="music-info-header"
            :style="{ textAlign: config.centerLyrics ? 'center' : 'left' }"
          >
            <div class="music-info-name" :title="playMusic.name">
              <n-ellipsis
                line-clamp="2"
                :tooltip="{
                  contentStyle: { maxWidth: '560px' },
                  zIndex: 100030
                }"
              >
                {{ playMusic.name }}
              </n-ellipsis>
            </div>
            <div class="music-info-singer">
              <span
                v-for="(item, index) in artistList"
                :key="index"
                class="artist-link"
                @click="handleArtistClick(item.id)"
              >
                {{ item.name }}{{ index < artistList.length - 1 ? ' / ' : '' }}
              </span>
            </div>
            <simple-play-bar
              v-if="!config.hideMiniPlayBar"
              class="inline-simple-bar"
              :class="{ 'is-centered': config.centerLyrics }"
              :pure-mode-enabled="config.pureModeEnabled"
              :isDark="isLightSurface"
            />
          </div>

          <n-layout
            ref="lrcSider"
            class="music-lrc"
            :native-scrollbar="false"
            @mouseover="mouseOverLayout"
            @mouseleave="mouseLeaveLayout"
          >
            <div class="music-lrc-container">
              <!-- 无时间戳歌词提示 -->
              <div v-if="lrcArray.length && !supportAutoScroll" class="music-lrc-text no-scroll-tip">
                <span>{{ t('player.lrc.noAutoScroll') }}</span>
              </div>
              <div
                v-if="activeLyricSourceLabel"
                class="music-lrc-text version-diff-tip"
                role="status"
              >
                <span>{{ activeLyricSourceLabel }}</span>
              </div>
              <div
                v-if="playbackVersionDiffHint.visible"
                class="music-lrc-text version-diff-tip"
                role="status"
              >
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </div>

              <div
                v-for="(item, index) in lrcArray"
                :id="`music-lrc-text-${index}`"
                :key="index"
                class="music-lrc-text"
                :class="{
                  'now-text': index === nowIndex,
                  'hover-text': item.text && item.startTime !== -1
                }"
                @click="item.startTime !== -1 ? setAudioTime(index) : null"
              >
                <!-- 逐字歌词显示 -->
                <div
                  v-if="item.hasWordByWord && item.words && item.words.length > 0"
                  class="word-by-word-lyric"
                >
                  <template v-for="(word, wordIndex) in item.words" :key="wordIndex">
                    <span class="lyric-word" :style="getWordStyle(index, wordIndex, word)">
                      {{ word.text }} </span
                    ><span class="lyric-word" v-if="word.space">&nbsp;</span></template
                  >
                </div>
                <!-- 普通歌词显示 -->
                <span v-else :style="getLrcStyle(index)">{{ item.text }}</span>
                <div v-if="config.showTranslation && item.trText" class="music-lrc-text-tr">
                  {{ item.trText }}
                </div>
              </div>

              <!-- 无歌词 / 纯音乐 -->
              <div v-if="!lrcArray.length" class="no-lyrics-state">
                <i class="ri-music-2-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.noLrc') }}</span>
              </div>
            </div>

            <!-- 歌词右下角矫正按钮组件 -->
            <lyric-correction-control
              v-if="!isMobile"
              :correction-time="correctionTime"
              @adjust="adjustCorrectionTime"
            />
          </n-layout>
        </div>
      </div>
    </div>
  </n-drawer>
</template>

<script setup lang="ts">
import { useDebounceFn } from '@vueuse/core';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import Cover3D from '@/components/cover/Cover3D.vue';
import LyricCorrectionControl from '@/components/lyric/LyricCorrectionControl.vue';
import LyricSettings from '@/components/lyric/LyricSettings.vue';
import PlaybackUnavailableNotice from '@/components/player/PlaybackUnavailableNotice.vue';
import SimplePlayBar from '@/components/player/SimplePlayBar.vue';
import {
  activeLyricSourceLabel,
  adjustCorrectionTime,
  artistList,
  correctionTime,
  lrcArray,
  nowIndex,
  nowTime,
  playbackVersionDiffHint,
  playMusic,
  setAudioTime,
  textColors,
  useLyricProgress
} from '@/hooks/MusicHook';
import { useArtist } from '@/hooks/useArtist';
import { usePlayerStore } from '@/store/modules/player';
import { useSettingsStore } from '@/store/modules/settings';
import { DEFAULT_LYRIC_CONFIG, LyricConfig } from '@/types/lyric';
import { getImgUrl, isMobile } from '@/utils';
import {
  DEFAULT_DYNAMIC_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette
} from '@/utils/coverColorExtractor';
import {
  applyLyricGradientColors,
  buildDesktopBackdropVars,
  getDesktopPlayerAriaLabels,
  isInteractiveControlForSpace
} from '@/utils/desktopPlayerPresentation';
import { animateGradient, getTextColors } from '@/utils/linearColor';

const { t } = useI18n();
const settingsStore = useSettingsStore();
const playerStore = usePlayerStore();
const { navigateToArtist } = useArtist();

const drawerTargetRef = ref<HTMLElement | null>(null);
const lrcSider = ref<any>(null);
const isMouse = ref(false);
const currentBackground = ref('');
const animationFrame = ref<number | null>(null);
const isLightSurface = ref(false);
const showStickyHeader = ref(false);
const lyricSettingsRef = ref<InstanceType<typeof LyricSettings>>();
const isSongChanging = ref(false);
const isFullScreen = ref(false);
const config = ref<LyricConfig>({ ...DEFAULT_LYRIC_CONFIG });

// 封面提取色板（仅在未开启自定义背景且允许动态背景时启用）
const coverRawUrl = computed(() => playMusic.value?.picUrl || playMusic.value?.al?.picUrl || '');
const dynamicBackgroundEnabled = computed(() => settingsStore.effectiveDynamicBackground);
const dynamicPalette = ref<DynamicCoverPalette>(DEFAULT_DYNAMIC_PALETTE);
let paletteReqSeq = 0;

watch(
  [coverRawUrl, dynamicBackgroundEnabled, () => config.value.useCustomBackground],
  async ([picUrl, enabled, useCustom]) => {
    const seq = ++paletteReqSeq;
    if (!enabled || useCustom || !picUrl) {
      dynamicPalette.value = DEFAULT_DYNAMIC_PALETTE;
      return;
    }
    const palette = await extractCoverPalette(getImgUrl(picUrl, '120y120'));
    if (seq === paletteReqSeq) {
      dynamicPalette.value = palette;
    }
  },
  { immediate: true }
);

// 计算自定义背景样式
const customBackgroundStyle = computed(() => {
  if (!config.value.useCustomBackground) {
    return null;
  }

  switch (config.value.backgroundMode) {
    case 'solid':
      return config.value.solidColor;
    case 'gradient': {
      const { colors, direction } = config.value.gradientColors;
      return `linear-gradient(${direction}, ${colors.join(', ')})`;
    }
    case 'image':
      if (!config.value.backgroundImage) return null;
      return config.value.backgroundImage;
    case 'css':
      return config.value.customCss || null;
    default:
      return null;
  }
});

// drawer 基础样式：自定义背景模式原样保留，默认/深浅主题使用中性封面氛围底色
const drawerBaseStyle = computed(() => {
  if (config.value.useCustomBackground && config.value.backgroundMode === 'image') {
    return { background: 'transparent' };
  }
  if (config.value.useCustomBackground && customBackgroundStyle.value) {
    return { background: customBackgroundStyle.value };
  }
  return { background: isLightSurface.value ? '#f3f5f8' : '#0f141e' };
});

// 背景图片层样式（仅在自定义图片模式下使用）
const backgroundImageStyle = computed(() => {
  const blur = config.value.imageBlur || 0;
  const brightness = config.value.imageBrightness || 100;
  return {
    backgroundImage: `url(${config.value.backgroundImage})`,
    filter: `blur(${blur}px) brightness(${brightness}%)`
  };
});

// 字体栈计算（限定作用域到 #drawer-target）
const resolvedFontFamily = computed(() => {
  const defaultFonts =
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  const newFont = settingsStore.setData.fontFamily;
  const fontScope = settingsStore.setData.fontScope;

  if (fontScope !== 'lyric' && fontScope !== 'global') {
    return defaultFonts;
  }
  if (!newFont || newFont === 'system-ui') {
    return defaultFonts;
  }
  const fontList = newFont.split(',').map((font) => {
    const trimmedFont = font.trim();
    return /[\s'"()]/.test(trimmedFont) && !/^['"].*['"]$/.test(trimmedFont)
      ? `"${trimmedFont}"`
      : trimmedFont;
  });
  return `${fontList.join(', ')}, ${defaultFonts}`;
});

// 作用域内 CSS 变量（不污染 document.documentElement）
const drawerTargetVars = computed<Record<string, string>>(() => ({
  ...buildDesktopBackdropVars({
    theme: config.value.theme,
    dynamicBackgroundEnabled: dynamicBackgroundEnabled.value,
    useCustomBackground: Boolean(config.value.useCustomBackground),
    isLightSurface: isLightSurface.value,
    palette: dynamicPalette.value
  }),
  '--current-font-family': resolvedFontFamily.value,
  '--lyric-font-size': `${config.value.fontSize || 22}px`,
  '--lyric-font-weight': String(config.value.fontWeight || 500),
  '--lyric-letter-spacing': `${config.value.letterSpacing ?? 0}px`,
  '--lyric-line-height': String(config.value.lineHeight || 1.65)
}));

const ariaLabels = computed(() =>
  getDesktopPlayerAriaLabels({
    isPlaying: playerStore.isPlay,
    isFullScreen: isFullScreen.value,
    isMuted: false,
    songTitle: playMusic.value?.name
  })
);

watch(
  () => lyricSettingsRef.value?.config,
  (newConfig) => {
    if (newConfig) {
      config.value = newConfig;
    }
  },
  { deep: true, immediate: true }
);

// 监听本地配置变化，保存到 localStorage
watch(
  () => config.value,
  (newConfig) => {
    localStorage.setItem('music-full-config', JSON.stringify(newConfig));
    if (lyricSettingsRef.value) {
      lyricSettingsRef.value.config = newConfig;
    }
  },
  { deep: true }
);

const supportAutoScroll = computed(() => {
  return lrcArray.value.length > 0 && lrcArray.value[0].startTime !== -1;
});

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false
  },
  background: {
    type: String,
    default: ''
  }
});

const themeMusic = {
  light: 'linear-gradient(to bottom, #ffffff, #f5f5f5)',
  dark: 'linear-gradient(to bottom, #1a1a1a, #000000)'
};

const emit = defineEmits(['update:modelValue']);

const isVisible = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value)
});

// 阻止已消费 Space 的控件/输入框向 document.onkeyup 冒泡，避免与全局空格切播重复触发
const handleDrawerKeyUp = (e: KeyboardEvent) => {
  if (e.code !== 'Space') return;
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (isInteractiveControlForSpace(target.tagName, target.getAttribute('role'), target.isContentEditable)) {
    e.stopPropagation();
  }
};

// 歌词滚动方法
const lrcScroll = (behavior: ScrollBehavior = 'smooth', forceTop: boolean = false) => {
  if (!isVisible.value || !lrcSider.value || !supportAutoScroll.value) return;
  const effectiveBehavior: ScrollBehavior = settingsStore.effectiveReducedMotion ? 'auto' : behavior;

  if (forceTop) {
    lrcSider.value.scrollTo({
      top: 0,
      behavior: effectiveBehavior
    });
    return;
  }

  if (isMouse.value) return;

  const nowEl = document.querySelector(`#music-lrc-text-${nowIndex.value}`) as HTMLElement;
  if (nowEl) {
    const containerHeight = lrcSider.value.$el.clientHeight;
    const elementTop = nowEl.offsetTop;
    const scrollTop = elementTop - containerHeight / 2 + nowEl.clientHeight / 2;

    lrcSider.value.scrollTo({
      top: scrollTop,
      behavior: effectiveBehavior
    });
  }
};

const debouncedLrcScroll = useDebounceFn(lrcScroll, 200);

const mouseOverLayout = () => {
  if (isMobile.value) return;
  isMouse.value = true;
};

let mouseLeaveTimer: ReturnType<typeof setTimeout> | null = null;
const mouseLeaveLayout = () => {
  if (isMobile.value) return;
  if (mouseLeaveTimer) clearTimeout(mouseLeaveTimer);
  mouseLeaveTimer = setTimeout(() => {
    isMouse.value = false;
    lrcScroll();
  }, 2000);
};

watch(nowIndex, () => {
  if (isSongChanging.value) return;
  debouncedLrcScroll();
});

watch(
  () => isVisible.value,
  () => {
    if (isVisible.value) {
      nextTick(() => {
        lrcScroll('auto');
      });
    }
  }
);

// 同步 textColors 供底部 PlayBar 保持高对比度（保持既有极性：theme='dark' 表示浅底深字，'light' 表示深底浅字）
const updateTextColorState = (background: string) => {
  let lightSurface = config.value.theme === 'light';

  if (config.value.useCustomBackground && background) {
    const computedColors = getTextColors(background);
    lightSurface = computedColors.active === '#000000';
  } else if (config.value.theme === 'dark') {
    lightSurface = false;
  } else if (config.value.theme === 'light') {
    lightSurface = true;
  } else {
    lightSurface = false;
  }

  isLightSurface.value = lightSurface;
  textColors.value = {
    theme: lightSurface ? 'dark' : 'light',
    active: lightSurface ? '#111827' : '#f8fafc',
    primary: lightSurface ? 'rgba(17, 24, 39, 0.68)' : 'rgba(248, 250, 252, 0.68)'
  };

  if (config.value.useCustomBackground && background) {
    if (settingsStore.effectiveReducedMotion || !currentBackground.value) {
      currentBackground.value = background;
    } else {
      if (animationFrame.value) {
        cancelAnimationFrame(animationFrame.value);
      }
      const result = animateGradient(currentBackground.value, background, (gradient) => {
        currentBackground.value = gradient;
      });
      if (typeof result === 'number') {
        animationFrame.value = result;
      }
    }
  } else {
    currentBackground.value = background;
  }
};

const targetBackground = computed(() => {
  if (config.value.useCustomBackground && customBackgroundStyle.value) {
    if (typeof customBackgroundStyle.value === 'string') {
      return customBackgroundStyle.value;
    }
  }
  if (config.value.theme !== 'default') {
    return themeMusic[config.value.theme] || props.background;
  }
  return props.background;
});

watch(
  [targetBackground, () => config.value.theme, () => config.value.useCustomBackground],
  ([newBg]) => {
    updateTextColorState(newBg || '');
  },
  { immediate: true }
);

const { getLrcStyle: originalLrcStyle } = useLyricProgress();

const getLrcStyle = (index: number) => {
  const colors = textColors.value || getTextColors();
  const originalStyle = originalLrcStyle(index);

  if (index === nowIndex.value) {
    if (originalStyle.backgroundImage) {
      return {
        ...originalStyle,
        backgroundImage: applyLyricGradientColors(
          originalStyle.backgroundImage,
          colors.active,
          colors.primary
        ),
        backgroundClip: 'text',
        WebkitBackgroundClip: 'text',
        color: 'transparent'
      };
    }
    return {
      color: colors.active
    };
  }

  return {
    color: colors.primary
  };
};

// 逐字歌词样式函数
const getWordStyle = (lineIndex: number, _wordIndex: number, word: any) => {
  const colors = textColors.value || getTextColors();
  if (lineIndex !== nowIndex.value) {
    return {
      color: colors.primary,
      transition: settingsStore.effectiveReducedMotion ? 'none' : 'color 0.25s ease',
      backgroundImage: 'none',
      WebkitTextFillColor: 'initial'
    };
  }

  const currentTime = (nowTime.value + correctionTime.value) * 1000;
  const wordStartTime = word.startTime;
  const wordEndTime = word.startTime + word.duration;

  if (word.duration > 0 && currentTime >= wordStartTime && currentTime < wordEndTime) {
    const progress = Math.min(Math.max((currentTime - wordStartTime) / word.duration, 0), 1);
    const progressPercent = Math.round(progress * 100);

    return {
      backgroundImage: `linear-gradient(to right, ${colors.active} 0%, ${colors.active} ${progressPercent}%, ${colors.primary} ${progressPercent}%, ${colors.primary} 100%)`,
      backgroundClip: 'text',
      WebkitBackgroundClip: 'text',
      WebkitTextFillColor: 'transparent',
      textShadow: `0 0 8px ${colors.active}30`,
      transition: settingsStore.effectiveReducedMotion ? 'none' : 'all 0.1s ease'
    };
  }
  if (currentTime >= wordEndTime) {
    return {
      color: colors.active,
      WebkitTextFillColor: 'initial',
      transition: 'none'
    };
  }
  return {
    color: colors.primary,
    WebkitTextFillColor: 'initial',
    transition: 'none'
  };
};

const handleArtistClick = (id: number) => {
  isVisible.value = false;
  navigateToArtist(id);
};

// 监听滚动事件
const handleScroll = () => {
  if (!lrcSider.value || !config.value.hideCover) return;
  const { scrollTop } = lrcSider.value.$el;
  showStickyHeader.value = scrollTop > 100;
};

const closeMusicFull = () => {
  if (isFullScreen.value && document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  isVisible.value = false;
  playerStore.setMusicFull(false);
};

// 全屏切换方法
const toggleFullScreen = async () => {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      isFullScreen.value = true;
    } else {
      await document.exitFullscreen();
      isFullScreen.value = false;
    }
  } catch (error) {
    console.error('全屏切换失败:', error);
  }
};

const handleFullScreenChange = () => {
  isFullScreen.value = Boolean(document.fullscreenElement);
};

onMounted(() => {
  const savedConfig = localStorage.getItem('music-full-config');
  if (savedConfig) {
    try {
      config.value = { ...config.value, ...JSON.parse(savedConfig) };
    } catch {
      // ignore corrupted config
    }
  }
  if (lrcSider.value?.$el) {
    lrcSider.value.$el.addEventListener('scroll', handleScroll);
  }
  document.addEventListener('fullscreenchange', handleFullScreenChange);
});

onBeforeUnmount(() => {
  if (animationFrame.value) {
    cancelAnimationFrame(animationFrame.value);
  }
  if (mouseLeaveTimer) {
    clearTimeout(mouseLeaveTimer);
  }
  if (lrcSider.value?.$el) {
    lrcSider.value.$el.removeEventListener('scroll', handleScroll);
  }
  document.removeEventListener('fullscreenchange', handleFullScreenChange);
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
});

// 歌曲切换时滚动到顶部
watch(
  () => playMusic.value.id,
  (newId, oldId) => {
    if (newId !== oldId && newId) {
      isSongChanging.value = true;
      setTimeout(() => {
        lrcScroll('auto', true);
        setTimeout(() => {
          isSongChanging.value = false;
        }, 300);
      }, 100);
    }
  }
);

defineExpose({
  lrcScroll,
  config
});
</script>

<style scoped lang="scss">
.background-layer {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  z-index: 0;
}

#drawer-target {
  @apply top-0 left-0 absolute overflow-hidden w-full h-full;
  color: var(--text-color-active);

  &.reduced-motion {
    *,
    *::before,
    *::after {
      animation: none !important;
      transition: none !important;
    }
  }

  button {
    font-family: inherit;

    &:focus-visible {
      outline: 2px solid var(--player-focus-ring);
      outline-offset: 2px;
    }
  }

  // 封面主导通透背景（无固定暖金色块，亮暗与极浅封面均高对比）
  .desktop-backdrop {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    pointer-events: none;
    background-color: var(--dyn-primary, #0f141e);
    transition: background-color 0.55s ease;

    .backdrop-cover-layer {
      position: absolute;
      inset: -12%;
      background-size: cover;
      background-position: center;
      filter: blur(56px) saturate(1.1);
      transform: scale(1.12);
      opacity: var(--player-cover-opacity, 0.4);
      transition: opacity 0.4s ease;
    }

    .backdrop-base-glow {
      position: absolute;
      inset: 0;
      background: linear-gradient(
        155deg,
        var(--dyn-primary, #0f141e) 0%,
        var(--dyn-secondary, #161e2c) 100%
      );
      opacity: 0.72;
      transition: opacity 0.4s ease;
    }

    .backdrop-ambient-wash {
      position: absolute;
      inset: 0;
      background: radial-gradient(
        90% 80% at 24% 38%,
        var(--dyn-accent-soft, rgba(148, 163, 184, 0.14)) 0%,
        transparent 68%
      );
      opacity: 0.42;
      transition: opacity 0.4s ease;
    }

    &.dynamic-disabled {
      .backdrop-cover-layer,
      .backdrop-ambient-wash {
        opacity: 0;
      }
    }

    .backdrop-scrim {
      position: absolute;
      inset: 0;
      background: linear-gradient(
        180deg,
        var(--player-scrim-top, rgba(10, 14, 22, 0.50)) 0%,
        var(--player-scrim-mid, rgba(10, 14, 22, 0.64)) 50%,
        var(--player-scrim-bottom, rgba(8, 11, 18, 0.90)) 100%
      );
    }
  }

  .content-wrapper {
    @apply relative z-[2] grid items-center mx-auto h-full;
    grid-template-columns: minmax(270px, min(40%, 420px)) minmax(0, 1fr);
    gap: clamp(24px, 4vw, 64px);
    max-width: 1520px;
    padding-top: clamp(54px, 7vh, 72px);
    padding-inline: clamp(24px, 4vw, 56px);
    padding-bottom: clamp(20px, 3vh, 36px);
    box-sizing: border-box;
    min-height: 0;
    transition: width 0.25s ease;

    &.single-column {
      grid-template-columns: minmax(0, 1fr);
    }

    @media (max-width: 759px) {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
      gap: 16px;
    }
  }

  &.has-bottom-playbar .content-wrapper {
    padding-bottom: clamp(88px, 11vh, 102px);
  }

  .left-side {
    @apply flex flex-col items-center justify-center min-h-0 max-h-full;
    overflow: hidden;
    gap: clamp(12px, 2vh, 22px);
    transition: opacity 0.25s ease;

    &.only-cover {
      .img-container {
        width: min(100%, clamp(210px, min(40vw, 44vh), 420px));
      }

      .music-info {
        max-width: 520px;
      }
    }

    .img-container {
      @apply relative aspect-square flex-shrink-0;
      width: min(100%, clamp(172px, min(26vw, 37vh), 380px));
      border-radius: 16px;
      box-shadow: 0 22px 48px rgba(0, 0, 0, 0.34);
    }

    .music-info {
      @apply w-full text-center flex-shrink-0;
      max-width: 390px;

      .music-content-name {
        @apply font-extrabold mb-1;
        font-size: clamp(20px, 2.2vw, 28px);
        line-height: 1.25;
        color: var(--text-color-active);
      }

      .music-content-singer {
        @apply opacity-85;
        font-size: clamp(13px, 1.3vw, 16px);
        line-height: 1.4;
        color: var(--text-color-primary);
      }

      .notice-slot {
        @apply empty:hidden mt-2;
      }

      .desktop-simple-bar {
        @apply mt-3;
      }
    }
  }

  .artist-link {
    cursor: pointer;
    transition: color 0.18s ease;

    &:hover {
      color: var(--text-color-active);
      text-decoration: underline;
    }
  }

  .right-side {
    @apply flex flex-col justify-center h-full min-h-0 min-w-0 relative overflow-hidden;

    &:hover .lyric-correction,
    &:focus-within .lyric-correction {
      opacity: 1 !important;
      pointer-events: auto !important;
    }

    &.full-width {
      .music-info-header,
      .music-lrc {
        width: 100%;
        max-width: 820px;
        margin-inline: auto;
      }

      .music-lrc {
        flex: 1;
        min-height: 0;
      }

      .music-lrc-container {
        padding: 18vh 0 28vh;
      }
    }

    .music-info-header {
      @apply flex-shrink-0 mb-3 pb-4 px-4;
      border-bottom: 1px solid var(--player-glass-border);

      .music-info-name {
        @apply font-extrabold mb-1;
        font-size: clamp(24px, 2.6vw, 32px);
        line-height: 1.25;
        color: var(--text-color-active);
      }

      .music-info-singer {
        font-size: clamp(14px, 1.3vw, 16px);
        color: var(--text-color-primary);
      }

      .inline-simple-bar {
        @apply mt-3;
        max-width: 420px;

        &.is-centered {
          margin-inline: auto;
        }
      }
    }

    &.center {
      .music-lrc {
        @apply w-full mx-auto text-center;
      }

      .music-lrc-text {
        @apply text-center;
        transform-origin: center center;
      }

      .word-by-word-lyric {
        @apply justify-center;
      }
    }

    &.hide {
      @apply hidden;
    }

    .music-lrc {
      @apply w-full h-full bg-transparent;
      mask-image: linear-gradient(
        to bottom,
        transparent 0%,
        black 8%,
        black 90%,
        transparent 100%
      );
      -webkit-mask-image: linear-gradient(
        to bottom,
        transparent 0%,
        black 8%,
        black 90%,
        transparent 100%
      );
    }

    .music-lrc-container {
      padding: 34vh 0;
      min-height: 100%;
    }

    .music-lrc-text {
      @apply cursor-pointer px-4 py-2.5 rounded-xl;
      font-family: var(--current-font-family);
      font-weight: var(--lyric-font-weight, 500);
      font-size: var(--lyric-font-size, 22px);
      letter-spacing: var(--lyric-letter-spacing, 0);
      line-height: var(--lyric-line-height, 1.65);
      color: var(--text-color-primary);
      opacity: 0.62;
      overflow-wrap: anywhere;
      transform-origin: left center;
      transition:
        opacity 0.22s ease,
        transform 0.22s ease,
        background-color 0.2s ease;

      &.now-text {
        opacity: 1;
        font-weight: 700;
        transform: scale(1.02);
        color: var(--text-color-active);
      }

      &.no-scroll-tip {
        @apply text-base opacity-65 cursor-default py-2;
        color: var(--text-color-primary);
        font-weight: normal;

        &:hover {
          background-color: transparent;
        }
      }

      span {
        background-clip: text !important;
        -webkit-background-clip: text !important;
      }

      &-tr {
        @apply font-normal mt-1;
        font-size: clamp(13px, calc(var(--lyric-font-size, 22px) * 0.66), 17px);
        line-height: 1.45;
        opacity: 0.78;
        color: var(--text-color-primary);
      }

      .word-by-word-lyric {
        @apply flex flex-wrap;

        .lyric-word {
          @apply inline-block;
          padding-right: 0;
          font-weight: inherit;
          font-size: inherit;
          letter-spacing: inherit;
          line-height: inherit;
          cursor: inherit;
          position: relative;
        }
      }
    }

    .hover-text {
      &:hover {
        opacity: 0.96;
        background-color: var(--hover-bg-color);

        span {
          color: var(--text-color-active) !important;
        }
      }
    }

    .no-lyrics-state {
      @apply flex flex-col items-center justify-center gap-2 py-12 text-center;
      color: var(--text-color-primary);
      font-size: 16px;

      i {
        font-size: 36px;
        opacity: 0.65;
      }
    }
  }

  &.reduced-motion .right-side .music-lrc-text.now-text {
    transform: none;
  }

  .control-left,
  .control-right {
    position: absolute;
    top: clamp(14px, 2.5vh, 24px);
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 8px;

    &.pure-mode {
      pointer-events: auto;

      .control-btn {
        opacity: 0;
        transition: opacity 0.25s ease;

        &:focus-visible {
          opacity: 1;
        }
      }

      &:hover .control-btn,
      &:focus-within .control-btn {
        opacity: 1;
      }
    }
  }

  .control-left {
    left: clamp(16px, 2.5vw, 28px);
  }

  .control-right {
    right: clamp(16px, 2.5vw, 28px);
  }

  .control-btn {
    @apply flex items-center justify-center rounded-full cursor-pointer transition-all duration-150;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 1px solid var(--player-glass-border);
    background: var(--player-glass-bg);
    color: var(--text-color-active);
    backdrop-filter: blur(12px);

    i {
      font-size: 20px;
      color: currentColor;
    }

    &:hover {
      background: var(--player-glass-hover);
    }

    &:active {
      transform: scale(0.94);
    }
  }
}

.version-diff-tip {
  font-size: 12px !important;
  line-height: 1.4 !important;
  opacity: 0.72;
  padding-top: 2px;
  padding-bottom: 6px;
}
</style>
