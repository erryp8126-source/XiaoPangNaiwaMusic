<template>
  <n-drawer
    v-model:show="isVisible"
    height="100%"
    placement="bottom"
    :style="{ background: '#0e1420' }"
    :to="`#layout-main`"
    :z-index="9998"
  >
    <div
      id="mobile-drawer-target"
      :class="[
        config.theme,
        `cover-style-${config.mobileCoverStyle}`,
        { 'is-landscape': isLandscape },
        { 'is-dark': isDark }
      ]"
    >
      <!-- 多层专辑封面流光氛围背景 -->
      <div
        class="aurora-backdrop"
        :class="{ 'dynamic-disabled': !dynamicBackgroundEnabled }"
        :style="auroraBackdropStyle"
        aria-hidden="true"
      >
        <div
          v-if="coverRawUrl && dynamicBackgroundEnabled"
          class="aurora-cover-layer"
          :style="{ backgroundImage: `url(${getImgUrl(coverRawUrl, '300y300')})` }"
        ></div>
        <div class="aurora-base-glow"></div>
        <div v-if="!settingsStore.effectiveReducedMotion" class="aurora-warm-orb"></div>
        <div v-if="!settingsStore.effectiveReducedMotion" class="aurora-sky-orb"></div>
        <div class="aurora-scrim"></div>
      </div>

      <!-- 顶部控制按钮 -->
      <div v-if="playMusic?.playLoading" class="loading-overlay">
        <i class="ri-loader-4-line loading-icon"></i>
      </div>
      <div
        class="control-btn absolute left-5"
        :class="{ 'pure-mode': config.pureModeEnabled }"
        @click="closeMusicFull"
      >
        <i class="ri-arrow-down-s-line"></i>
      </div>

      <!-- 右上角统一二级抽屉入口（收拢 EQ / 睡眠定时 / 音源详情 / 缓存清理） -->
      <div
        class="control-btn absolute right-5 flex items-center gap-2"
        :class="[
          { 'pure-mode': config.pureModeEnabled },
          hasSleepTimerActive ? '!w-auto !px-3' : ''
        ]"
      >
        <!-- 定时器倒计时显示 -->
        <div
          v-if="hasSleepTimerActive"
          class="flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400/20 text-xs text-amber-200"
          @click="showPlayerSettings = true"
        >
          <i class="ri-timer-line text-amber-300"></i>
          <span class="font-medium tabular-nums">{{ sleepTimerDisplayText }}</span>
        </div>
        <div class="flex items-center justify-center" @click="showPlayerSettings = true">
          <i class="ri-more-2-fill"></i>
        </div>
      </div>

      <!-- 播放设置弹窗 -->
      <mobile-player-settings v-model:visible="showPlayerSettings" />

      <div
        v-if="showLyricCorrection && supportAutoScroll && (showFullLyrics || isLandscape)"
        id="mobile-lyric-correction"
        class="lyric-correction-panel"
        role="group"
        aria-label="歌词时间微调"
      >
        <div class="flex items-center justify-between gap-2 px-2">
          <span class="font-semibold">歌词时间微调</span>
          <output>
            {{ correctionTime > 0 ? '提前 ' : correctionTime < 0 ? '延后 ' : '' }}{{
              Math.abs(correctionTime).toFixed(1)
            }} 秒
          </output>
        </div>
        <div class="flex items-center gap-1">
          <button type="button" @click="adjustCorrectionTime(0.5)">提前 0.5秒</button>
          <button type="button" @click="adjustCorrectionTime(-0.5)">延后 0.5秒</button>
          <button type="button" :disabled="correctionTime === 0" @click="resetCorrectionTime">
            重置
          </button>
          <button type="button" @click="showLyricCorrection = false">完成</button>
        </div>
      </div>

      <!-- 全屏歌词页面 - 竖屏模式下 -->
      <transition name="fade">
        <div v-if="showFullLyrics && !isLandscape" class="fullscreen-lyrics" :class="config.theme">
          <div class="fullscreen-header">
            <div class="flex gap-2">
              <button type="button" class="lyric-header-button" @click="closeFullLyrics">
                <i class="ri-disc-line" aria-hidden="true"></i>
                <span>返回封面</span>
              </button>
              <button
                v-if="supportAutoScroll"
                type="button"
                class="lyric-header-button"
                aria-controls="mobile-lyric-correction"
                :aria-expanded="showLyricCorrection"
                @click="showLyricCorrection = !showLyricCorrection"
              >
                <i class="ri-timer-line" aria-hidden="true"></i>
                <span>歌词微调</span>
              </button>
            </div>
            <div class="song-title">{{ playMusic.name }}</div>
            <div class="artist-name">
              <span v-for="(item, index) in artistList" :key="index">
                {{ item.name }}{{ index < artistList.length - 1 ? ' / ' : '' }}
              </span>
            </div>
          </div>

          <div
            ref="lyricsScrollerRef"
            class="lyrics-scroller"
            @pointerdown="rememberLyricTap"
            @pointermove="cancelMovedLyricTap"
            @pointercancel="lyricTapStart = null"
            @click="handleLyricBackgroundClick"
            @touchstart="handleTouchStart"
            @touchend="handleTouchEnd"
            @touchcancel="handleTouchEnd"
            @scroll="handleScroll"
          >
            <div class="lyrics-padding-top"></div>
            <!-- 无时间戳歌词提示 -->
            <div v-if="!supportAutoScroll" class="lyric-line no-scroll-tip">
              <span>{{ t('player.lrc.noAutoScroll') }}</span>
            </div>
            <div v-if="activeLyricSourceLabel" class="version-diff-hint-row is-lyric-top" role="status">
              <span class="version-diff-hint-pill is-static">
                <span>{{ activeLyricSourceLabel }}</span>
              </span>
            </div>
            <div v-if="playbackVersionDiffHint.visible" class="version-diff-hint-row is-lyric-top" role="status">
              <button
                v-if="supportAutoScroll"
                type="button"
                class="version-diff-hint-pill"
                @click.stop="openVersionDiffLyricAdjust"
              >
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </button>
              <span v-else class="version-diff-hint-pill is-static">
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </span>
            </div>
            <div
              v-for="(item, index) in lrcArray"
              :key="index"
              :id="`lyric-line-${index}`"
              class="lyric-line"
              :class="{
                'now-text': index === nowIndex,
                'hover-text': item.text && item.startTime !== -1
              }"
              @click.stop="item.startTime !== -1 ? seekToLyricLine(index) : null"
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
              <div v-if="config.showTranslation && item.trText" class="translation">
                {{ item.trText }}
              </div>
            </div>
            <div class="lyrics-padding-bottom"></div>
          </div>
        </div>
      </transition>

      <!-- 主要内容区域 - 竖屏模式下的普通布局 -->
      <transition name="fade">
        <div v-if="!showFullLyrics && !isLandscape" class="ios-layout-container">
          <!-- 封面区域（支持左右滑动切歌、下拉收起播放器、轻点切换样式） -->
          <div
            class="cover-container"
            :class="{
              'record-style': config.mobileCoverStyle === 'record',
              'square-style': config.mobileCoverStyle === 'square',
              'full-style': config.mobileCoverStyle === 'full',
              paused: !play || settingsStore.effectiveReducedMotion
            }"
            :style="coverSwipeStyle"
            @touchstart="handleCoverTouchStart"
            @touchmove="handleCoverTouchMove"
            @touchend="handleCoverTouchEnd"
            @click="handleCoverClick"
          >
            <div class="img-wrapper">
              <div
                class="cover-placeholder"
                :class="{ 'is-hidden': Boolean(resolvedCoverSrc && isCoverLoaded && !isCoverError) }"
                aria-hidden="true"
              >
                <i class="ri-disc-fill"></i>
              </div>
              <img
                v-if="resolvedCoverSrc && !isCoverError"
                :key="coverRenderKey"
                ref="PicImgRef"
                :src="resolvedCoverSrc"
                alt=""
                decoding="async"
                class="cover-image"
                :class="{
                  'full-blend': config.mobileCoverStyle === 'full',
                  'is-loaded': isCoverLoaded
                }"
                @load="handleCoverLoad"
                @error="handleCoverError"
              />
            </div>
          </div>

          <div class="px-1 flex-1 flex flex-col justify-around w-[86%]">
            <!-- 歌曲信息（现代左文右心布局） -->
            <div class="song-info song-info-modern">
              <div class="song-meta-col">
                <div class="song-title-container">
                  <h1 class="song-title">{{ playMusic.name }}</h1>
                </div>
                <p class="song-artist">
                  <span
                    v-for="(item, index) in artistList"
                    :key="index"
                    class="artist-name"
                    @click="handleArtistClick(item.id)"
                  >
                    {{ item.name }}
                    {{ index < artistList.length - 1 ? ' / ' : '' }}
                  </span>
                </p>
              </div>
              <div class="favorite-icon favorite-pill" @click="toggleFavorite">
                <i class="ri-heart-3-fill" :class="{ favorite: isFavorite }"></i>
              </div>
            </div>

            <!-- 歌词区域（主行展示当前正在唱的一句，次行展示下一句或当前句翻译） -->
            <div class="lyrics-container" v-if="!config.hideLyrics" @click="showFullLyricScreen">
              <div v-if="visibleLyrics.length > 0" class="lyrics-wrapper">
                <div
                  v-for="line in visibleLyrics"
                  :key="line.key"
                  class="lyric-line mini-lyric-line"
                  :class="{
                    'is-current': line.role === 'current',
                    'is-secondary': line.role !== 'current',
                    'is-translation': line.role === 'translation'
                  }"
                >
                  <!-- 逐字歌词显示（仅当前句生效） -->
                  <div
                    v-if="line.role === 'current' && line.hasWordByWord && line.words && line.words.length > 0"
                    class="word-by-word-lyric"
                  >
                    <template v-for="(word, wordIndex) in line.words" :key="wordIndex">
                      <span
                        class="lyric-word"
                        :style="getWordStyle(line.originalIndex, wordIndex, word)"
                      >
                        {{ word.text }}</span
                      ><span v-if="word.space">&nbsp;</span></template
                    >
                  </div>
                  <!-- 普通歌词或次行（下一句 / 翻译）显示 -->
                  <span v-else class="mini-lyric-text">{{ line.text }}</span>
                </div>
              </div>
              <div v-else class="no-lyrics">
                {{ t('player.lrc.noLrc') }}
              </div>
            </div>
          </div>
        </div>
      </transition>

      <!-- 横屏模式布局 -->
      <div v-if="isLandscape" class="landscape-layout">
        <!-- 左侧封面和进度条 -->
        <div class="landscape-left-section">
          <div
            class="landscape-cover-container cover-container"
            :class="{
              'record-style': config.mobileCoverStyle === 'record',
              'square-style': config.mobileCoverStyle === 'square',
              'full-style': config.mobileCoverStyle === 'full',
              paused: !play || settingsStore.effectiveReducedMotion
            }"
            @click="cycleCoverStyle"
          >
            <div class="img-wrapper">
              <div
                class="cover-placeholder"
                :class="{ 'is-hidden': Boolean(resolvedCoverSrc && isCoverLoaded && !isCoverError) }"
                aria-hidden="true"
              >
                <i class="ri-disc-fill"></i>
              </div>
              <img
                v-if="resolvedCoverSrc && !isCoverError"
                :key="coverRenderKey"
                ref="landscapeCoverImgRef"
                :src="resolvedCoverSrc"
                alt=""
                decoding="async"
                class="cover-image"
                :class="{
                  'full-blend': config.mobileCoverStyle === 'full',
                  'is-loaded': isCoverLoaded
                }"
                @load="handleCoverLoad"
                @error="handleCoverError"
              />
            </div>
          </div>

          <!-- 左侧进度条 -->
          <div class="landscape-progress-container">
            <div v-if="playbackBadgeText" class="audio-meta-pill-row landscape-meta-row">
              <span
                class="audio-meta-pill"
                :class="`source-${currentPlaybackMeta?.sourceCategory || 'official'}`"
              >
                <i class="audio-meta-icon" :class="playbackSourceIcon"></i>
                <span class="audio-meta-text">{{ playbackBadgeText }}</span>
              </span>
            </div>
            <div
              v-if="playbackVersionDiffHint.visible"
              class="version-diff-hint-row landscape-hint-row"
              role="status"
            >
              <button
                v-if="supportAutoScroll"
                type="button"
                class="version-diff-hint-pill"
                @click.stop="openVersionDiffLyricAdjust"
              >
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </button>
              <span v-else class="version-diff-hint-pill is-static">
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </span>
            </div>
            <div class="time-info">
              <span class="current-time">{{ secondToMinute(displayTime) }}</span>
              <span class="total-time">{{ secondToMinute(allTime) }}</span>
            </div>
            <div
              class="apple-style-progress"
              :class="{ dragging: isDraggingProgress }"
              @pointerdown="handleProgressPointerDown"
              @pointermove="handleProgressPointerMove"
              @pointerup="handleProgressPointerUp"
              @pointercancel="handleProgressPointerCancel"
            >
              <div class="progress-track">
                <div
                  class="progress-fill"
                  :style="{ width: `${displayProgressPercent}%` }"
                ></div>
                <div
                  class="progress-thumb"
                  :class="{ active: isDraggingProgress }"
                  :style="{ left: `${displayProgressPercent}%` }"
                >
                  <div v-if="isDraggingProgress" class="thumb-time-bubble">
                    {{ secondToMinute(displayTime) }}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 右侧歌词区域 -->
        <div class="landscape-lyrics-section">
          <!-- 歌曲信息放置在顶部 -->
          <div class="landscape-song-info">
            <div class="flex flex-col flex-1">
              <h1 class="song-title">{{ playMusic.name }}</h1>
              <p class="song-artist">
                <span
                  v-for="(item, index) in artistList"
                  :key="index"
                  class="artist-name"
                  @click="handleArtistClick(item.id)"
                >
                  {{ item.name }}{{ index < artistList.length - 1 ? ' / ' : '' }}
                </span>
              </p>
            </div>
            <button
              v-if="supportAutoScroll"
              type="button"
              class="lyric-header-button"
              aria-controls="mobile-lyric-correction"
              :aria-expanded="showLyricCorrection"
              @click="showLyricCorrection = !showLyricCorrection"
            >
              歌词微调
            </button>
            <div class="favorite-icon landscape" @click="toggleFavorite">
              <i class="ri-heart-3-fill" :class="{ favorite: isFavorite }"></i>
            </div>
          </div>

          <!-- 歌词滚动区域 -->
          <div
            ref="landscapeLyricsRef"
            class="landscape-lyrics-scroller"
            @touchstart="handleTouchStart"
            @touchend="handleTouchEnd"
            @touchcancel="handleTouchEnd"
            @scroll="handleScroll"
          >
            <div class="lyrics-padding-top"></div>
            <!-- 无时间戳歌词提示 -->
            <div v-if="!supportAutoScroll" class="lyric-line no-scroll-tip">
              <span>{{ t('player.lrc.noAutoScroll') }}</span>
            </div>
            <div v-if="activeLyricSourceLabel" class="version-diff-hint-row is-lyric-top" role="status">
              <span class="version-diff-hint-pill is-static">
                <span>{{ activeLyricSourceLabel }}</span>
              </span>
            </div>
            <div v-if="playbackVersionDiffHint.visible" class="version-diff-hint-row is-lyric-top" role="status">
              <button
                v-if="supportAutoScroll"
                type="button"
                class="version-diff-hint-pill"
                @click.stop="openVersionDiffLyricAdjust"
              >
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </button>
              <span v-else class="version-diff-hint-pill is-static">
                <i class="ri-information-line" aria-hidden="true"></i>
                <span>{{ t('player.lrc.versionDiffHint') }}</span>
              </span>
            </div>
            <div
              v-for="(item, index) in lrcArray"
              :key="index"
              :id="`landscape-lyric-line-${index}`"
              class="lyric-line"
              :class="{
                'now-text': index === nowIndex,
                'hover-text': item.text && item.startTime !== -1
              }"
              @click="item.startTime !== -1 ? seekToLyricLine(index) : null"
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
              <div v-if="config.showTranslation && item.trText" class="translation">
                {{ item.trText }}
              </div>
            </div>
            <div class="lyrics-padding-bottom"></div>
          </div>

          <!-- 右下角控制按钮 -->
          <div class="landscape-main-controls">
            <div class="main-button prev" @click="prevSong">
              <i class="ri-skip-back-fill"></i>
            </div>
            <div class="main-button play-pause" @click="togglePlay">
              <i :class="playIcon"></i>
            </div>
            <div class="main-button next" @click="nextSong">
              <i class="ri-skip-forward-fill"></i>
            </div>
          </div>
        </div>
      </div>

      <!-- 竖屏模式的控制区域 -->
      <div
        v-if="!isLandscape"
        class="unified-controls"
        :class="{ 'fullscreen-mode': showFullLyrics }"
      >
        <!-- 音源与音质状态胶囊（轻点直接展开二级抽屉查看音源详情） -->
        <div class="mb-2">
          <playback-unavailable-notice variant="immersive" />
        </div>
        <div v-if="!showFullLyrics && playbackBadgeText" class="audio-meta-pill-row">
          <button
            type="button"
            class="audio-meta-pill cursor-pointer active:scale-95 transition-transform"
            :class="`source-${currentPlaybackMeta?.sourceCategory || 'official'}`"
            @click="showPlayerSettings = true"
          >
            <i class="audio-meta-icon" :class="playbackSourceIcon"></i>
            <span class="audio-meta-text">{{ playbackBadgeText }}</span>
            <i class="ri-arrow-right-s-line text-xs opacity-70"></i>
          </button>
        </div>
        <div
          v-if="!showFullLyrics && playbackVersionDiffHint.visible"
          class="version-diff-hint-row"
          role="status"
        >
          <button
            v-if="supportAutoScroll"
            type="button"
            class="version-diff-hint-pill"
            @click.stop="openVersionDiffLyricAdjust"
          >
            <i class="ri-information-line" aria-hidden="true"></i>
            <span>{{ t('player.lrc.versionDiffHint') }}</span>
          </button>
          <span v-else class="version-diff-hint-pill is-static">
            <i class="ri-information-line" aria-hidden="true"></i>
            <span>{{ t('player.lrc.versionDiffHint') }}</span>
          </span>
        </div>

        <!-- 进度条 (奶娃暖阳触控流畅版) -->
        <div class="progress-container">
          <div class="time-info">
            <span class="current-time">{{ secondToMinute(displayTime) }}</span>
            <span class="total-time">{{ secondToMinute(allTime) }}</span>
          </div>
          <div
            class="apple-style-progress"
            :class="{ dragging: isDraggingProgress }"
            @pointerdown="handleProgressPointerDown"
            @pointermove="handleProgressPointerMove"
            @pointerup="handleProgressPointerUp"
            @pointercancel="handleProgressPointerCancel"
          >
            <div class="progress-track">
              <div
                class="progress-fill"
                :style="{ width: `${displayProgressPercent}%` }"
              ></div>
              <div
                class="progress-thumb"
                :class="{ active: isDraggingProgress }"
                :style="{ left: `${displayProgressPercent}%` }"
              >
                <div v-if="isDraggingProgress" class="thumb-time-bubble">
                  {{ secondToMinute(displayTime) }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 控制按钮 -->
        <div class="control-buttons">
          <div class="side-button" @click="togglePlayMode">
            <i :class="[playModeIcon, { 'intelligence-active': playMode === 3 }]"></i>
          </div>
          <div class="main-button prev" @click="prevSong">
            <i class="ri-skip-back-fill"></i>
          </div>
          <div class="main-button play-pause" @click="togglePlay">
            <i :class="playIcon"></i>
          </div>
          <div class="main-button next" @click="nextSong">
            <i class="ri-skip-forward-fill"></i>
          </div>
          <div class="side-button" @click="showPlaylist">
            <i class="iconfont icon-list"></i>
          </div>
        </div>
      </div>
    </div>
  </n-drawer>
</template>

<script setup lang="ts">
import { useWindowSize } from '@vueuse/core';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import MobilePlayerSettings from '@/components/player/MobilePlayerSettings.vue';
import PlaybackUnavailableNotice from '@/components/player/PlaybackUnavailableNotice.vue';
import {
  activeLyricSourceLabel,
  adjustCorrectionTime,
  allTime,
  artistList,
  correctionTime,
  lrcArray,
  nowIndex,
  nowTime,
  playbackVersionDiffHint,
  playMusic,
  refreshLyricPosition,
  resetCorrectionTime,
  setAudioTime,
  setUserSeeking,
  textColors,
  useLyricProgress
} from '@/hooks/MusicHook';
import { useArtist } from '@/hooks/useArtist';
import { usePlayMode } from '@/hooks/usePlayMode';
import { audioService } from '@/services/audioService';
import { usePlayerStore } from '@/store/modules/player';
import { useSettingsStore } from '@/store/modules/settings';
import { DEFAULT_LYRIC_CONFIG, LyricConfig } from '@/types/lyric';
import { getImgUrl, secondToMinute } from '@/utils';
import { registerAndroidBackHandler, triggerHaptic } from '@/utils/androidBridge';
import {
  DEFAULT_DYNAMIC_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette
} from '@/utils/coverColorExtractor';
import { animateGradient, getHoverBackgroundColor, getTextColors } from '@/utils/linearColor';
import { getMobileMiniLyricLines } from '@/utils/miniLyricLines';
import { formatPlaybackBadgeText, inferPlaybackMetaFromUrl } from '@/utils/playbackMeta';
import { isCoverImagePreloaded } from '@/utils/playerUtils';
import { showBottomToast } from '@/utils/shortcutToast';

const { t } = useI18n();
const playerStore = usePlayerStore();
const settingsStore = useSettingsStore();

// 封面加载与音画同步（切歌时通过 key 立即卸载旧图，加载完成前显示柔和占位底图并淡入）
const coverRawUrl = computed(() => playMusic.value?.picUrl || playMusic.value?.al?.picUrl || '');
const resolvedCoverSrc = computed(() =>
  coverRawUrl.value ? getImgUrl(coverRawUrl.value, '500y500') : ''
);
const coverRenderKey = computed(() => `${playMusic.value?.id ?? ''}|${resolvedCoverSrc.value}`);
const PicImgRef = ref<HTMLImageElement | null>(null);
const landscapeCoverImgRef = ref<HTMLImageElement | null>(null);
const isCoverLoaded = ref(false);
const isCoverError = ref(false);

watch(
  coverRenderKey,
  () => {
    isCoverError.value = false;
    isCoverLoaded.value = Boolean(
      resolvedCoverSrc.value && isCoverImagePreloaded(resolvedCoverSrc.value)
    );
    nextTick(() => {
      const portraitEl = PicImgRef.value;
      const landscapeEl = landscapeCoverImgRef.value;
      if (
        (portraitEl && portraitEl.complete && portraitEl.naturalWidth > 0) ||
        (landscapeEl && landscapeEl.complete && landscapeEl.naturalWidth > 0)
      ) {
        isCoverLoaded.value = true;
      }
    });
  },
  { immediate: true }
);

const handleCoverLoad = () => {
  isCoverLoaded.value = true;
  isCoverError.value = false;
};

const handleCoverError = () => {
  isCoverLoaded.value = false;
  isCoverError.value = true;
};

// 封面动态弥散背景（省电/减少动效模式下自动关闭）
const dynamicBackgroundEnabled = computed(() => settingsStore.effectiveDynamicBackground);
const dynamicPalette = ref<DynamicCoverPalette>(DEFAULT_DYNAMIC_PALETTE);
let paletteReqSeq = 0;

watch(
  [coverRawUrl, dynamicBackgroundEnabled],
  async ([picUrl, enabled]) => {
    const seq = ++paletteReqSeq;
    if (!enabled || !picUrl) {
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

const auroraBackdropStyle = computed(() => {
  const palette = dynamicPalette.value;
  if (!dynamicBackgroundEnabled.value) {
    return {
      '--dyn-primary': '#0f1522',
      '--dyn-secondary': '#141d30',
      '--dyn-orb-primary': 'rgba(255, 194, 46, 0.2)',
      '--dyn-orb-secondary': 'rgba(91, 196, 240, 0.16)'
    };
  }
  return {
    '--dyn-primary': palette.primaryCss,
    '--dyn-secondary': palette.secondaryCss,
    '--dyn-orb-primary': palette.orbPrimaryCss,
    '--dyn-orb-secondary': palette.orbSecondaryCss
  };
});

// 音源与音质状态胶囊
const currentPlaybackMeta = computed(() => {
  const song = playMusic.value;
  if (!song || !song.id) return null;
  if (song.playbackMeta) return song.playbackMeta;
  if (!song.playMusicUrl) return null;
  return inferPlaybackMetaFromUrl(song.playMusicUrl, {
    isDownloaded: Boolean(song.isDownloadedTrack),
    fallbackQuality: settingsStore.setData?.musicQuality || 'higher'
  });
});

const playbackBadgeText = computed(() => formatPlaybackBadgeText(currentPlaybackMeta.value));

const playbackSourceIcon = computed(() => {
  switch (currentPlaybackMeta.value?.sourceCategory) {
    case 'local':
      return 'ri-folder-music-line';
    case 'downloaded':
      return 'ri-download-cloud-2-line';
    case 'cache':
      return 'ri-hard-drive-2-line';
    case 'lx':
      return 'ri-sparkling-2-line';
    case 'unblock':
    case 'custom':
      return 'ri-route-line';
    default:
      return 'ri-hq-line';
  }
});

// 播放控制相关
const play = computed(() => playerStore.isPlay);
const isPlayLoading = computed(() =>
  Boolean(playMusic.value?.playLoading || playerStore.isBuffering)
);
const playIcon = computed(() =>
  isPlayLoading.value ? 'ri-loader-4-line animate-spin' : play.value ? 'ri-pause-fill' : 'ri-play-fill'
);

// 播放设置弹窗
const showPlayerSettings = ref(false);

// 定时器相关
const sleepTimerRefresh = ref(0);
let sleepTimerInterval: ReturnType<typeof setInterval> | null = null;

const hasSleepTimerActive = computed(() => playerStore.hasSleepTimerActive);

const sleepTimerDisplayText = computed(() => {
  void sleepTimerRefresh.value; // 触发响应式更新

  const timer = playerStore.sleepTimer;
  if (timer.type === 'time' && timer.endTime) {
    const remaining = Math.max(0, timer.endTime - Date.now());
    const totalSeconds = Math.floor(remaining / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }
  if (timer.type === 'songs' && timer.remainingSongs) {
    return `${timer.remainingSongs}首`;
  }
  if (timer.type === 'end') {
    return '列表结束';
  }
  return '';
});

// 启动/停止定时器刷新
watch(
  hasSleepTimerActive,
  (active) => {
    if (active && playerStore.sleepTimer.type === 'time') {
      if (!sleepTimerInterval) {
        sleepTimerInterval = setInterval(() => {
          sleepTimerRefresh.value = Date.now();
        }, 1000);
      }
    } else {
      if (sleepTimerInterval) {
        clearInterval(sleepTimerInterval);
        sleepTimerInterval = null;
      }
    }
  },
  { immediate: true }
);

// 播放模式
const { playMode, playModeIcon, playModeText, togglePlayMode: togglePlayModeBase } = usePlayMode();
// 打开播放列表
const showPlaylist = () => {
  playerStore.setPlayListDrawerVisible(true);
};

// 喜欢歌曲
const isFavorite = computed(() => {
  return playMusic.value?.id ? playerStore.isFavorite(playMusic.value.id, playMusic.value) : false;
});

const toggleFavorite = () => {
  if (isFavorite.value) {
    triggerHaptic('selection');
    playerStore.removeFromFavorite(playMusic.value.id, playMusic.value);
  } else {
    triggerHaptic('success');
    playerStore.addToFavorite(playMusic.value.id, playMusic.value);
  }
};

// 歌词全屏控制
const showFullLyrics = ref(false);
const showLyricCorrection = ref(false);
const lyricsScrollerRef = ref<HTMLElement | null>(null);
let lyricTapStart: { x: number; y: number; scrollTop: number } | null = null;
const isTouchScrolling = ref(false);
const autoScrollTimer = ref<number | null>(null);
const isSongChanging = ref(false);

// 横屏检测相关
const { width, height } = useWindowSize();
const isLandscape = computed(() => width.value > height.value);
const landscapeLyricsRef = ref<HTMLElement | null>(null);

// 监听横屏变化
watch(isLandscape, (newVal) => {
  if (newVal) {
    // 横屏模式下，确保歌词容器可见并滚动到当前歌词
    nextTick(() => {
      setTimeout(() => {
        scrollToCurrentLyric(true, landscapeLyricsRef.value);
      }, 300);
    });
  }
});

// 显示全屏歌词
// 显示全屏歌词
const showFullLyricScreen = () => {
  showFullLyrics.value = true;

  // 使用多次延迟尝试滚动，确保能够滚动到当前歌词
  nextTick(() => {
    scrollToCurrentLyric(true);

    setTimeout(() => {
      scrollToCurrentLyric(true);
    }, 200);

    setTimeout(() => {
      scrollToCurrentLyric(true);
    }, 500);
  });
};

const supportAutoScroll = computed(() => {
  return lrcArray.value.length > 0 && lrcArray.value[0].startTime !== -1;
});

const openVersionDiffLyricAdjust = () => {
  if (!isLandscape.value && !showFullLyrics.value) {
    showFullLyricScreen();
  }
  if (supportAutoScroll.value) {
    showLyricCorrection.value = true;
  }
};

const releaseLyricScroll = () => {
  isTouchScrolling.value = false;
  if (autoScrollTimer.value !== null) {
    clearTimeout(autoScrollTimer.value);
    autoScrollTimer.value = null;
  }
};

// 关闭全屏歌词
const closeFullLyrics = () => {
  showFullLyrics.value = false;
  showLyricCorrection.value = false;
  releaseLyricScroll();
};

const rememberLyricTap = (event: PointerEvent) => {
  const scroller = lyricsScrollerRef.value;
  lyricTapStart = event.isPrimary && event.button === 0 && scroller
    ? { x: event.clientX, y: event.clientY, scrollTop: scroller.scrollTop }
    : null;
};

const cancelMovedLyricTap = (event: PointerEvent) => {
  if (lyricTapStart && Math.hypot(event.clientX - lyricTapStart.x, event.clientY - lyricTapStart.y) > 8) {
    lyricTapStart = null;
  }
};

const handleLyricBackgroundClick = (event: MouseEvent) => {
  const tap = lyricTapStart;
  lyricTapStart = null;
  if (
    !tap ||
    Math.abs((lyricsScrollerRef.value?.scrollTop ?? 0) - tap.scrollTop) > 1 ||
    !(event.target instanceof Element) ||
    event.target.closest('.lyric-line')
  ) {
    return;
  }
  closeFullLyrics();
};

// 滚动到当前歌词，添加错误处理和日志
const scrollToCurrentLyric = (immediate = false, customScrollerRef?: HTMLElement | null) => {
  try {
    const scrollerRef = customScrollerRef || lyricsScrollerRef.value;
    if (!scrollerRef) {
      console.log('歌词容器引用不存在');
      return;
    }

    if (!supportAutoScroll.value) {
      console.log('歌词不支持自动滚动');
      return;
    }

    // 如果用户正在手动滚动，不打断他们的操作
    if (isTouchScrolling.value && !immediate) {
      return;
    }

    const prefix = customScrollerRef ? 'landscape-' : '';
    const activeEl = document.getElementById(`${prefix}lyric-line-${nowIndex.value}`);
    if (!activeEl) {
      console.log(`找不到当前歌词元素: ${prefix}lyric-line-${nowIndex.value}`);
      return;
    }

    const containerRect = scrollerRef.getBoundingClientRect();
    const lineRect = activeEl.getBoundingClientRect();

    // 优化滚动位置计算，确保当前歌词在视图中央
    const scrollTop =
      scrollerRef.scrollTop +
      (lineRect.top - containerRect.top) -
      containerRect.height / 2 +
      lineRect.height / 2;

    console.log(`滚动到歌词 #${nowIndex.value}, 位置: ${scrollTop}px`);

    scrollerRef.scrollTo({
      top: scrollTop,
      behavior: immediate ? 'auto' : 'smooth'
    });
  } catch (err) {
    console.error('滚动歌词出错:', err);
  }
};

const centerVisibleLyric = () => {
  if (isLandscape.value) {
    scrollToCurrentLyric(false, landscapeLyricsRef.value);
  } else if (showFullLyrics.value) {
    scrollToCurrentLyric();
  }
};

const seekToLyricLine = (index: number) => {
  releaseLyricScroll();
  setAudioTime(index);
  void nextTick(centerVisibleLyric);
};

// 歌词换行后再滚动，避免每次播放计时更新都打断滚动动画。
watch([nowIndex, lrcArray], () => {
  if (!isSongChanging.value) void nextTick(centerVisibleLyric);
});

// 当显示状态变化时，触发滚动
watch(showFullLyrics, (newVal) => {
  if (newVal) {
    nextTick(() => {
      setTimeout(() => {
        scrollToCurrentLyric(true);
      }, 300);
    });
  }
});

const handleTouchStart = () => {
  releaseLyricScroll();
  isTouchScrolling.value = true;
};

const handleTouchEnd = () => {
  if (!isTouchScrolling.value) return;
  if (autoScrollTimer.value !== null) clearTimeout(autoScrollTimer.value);

  autoScrollTimer.value = window.setTimeout(() => {
    releaseLyricScroll();
    centerVisibleLyric();
  }, 3000);
};

const handleScroll = () => {
  // 惯性滚动停止后，再给用户三秒阅读时间。
  if (autoScrollTimer.value !== null) handleTouchEnd();
};

// 封面手势：左滑下一首、右滑上一首、下拉收起播放页
const coverTouchStartX = ref(0);
const coverTouchStartY = ref(0);
const coverSwipeOffsetX = ref(0);
const coverSwipeOffsetY = ref(0);
const coverSwipeActive = ref(false);
let suppressNextCoverClick = false;

const coverSwipeStyle = computed(() => {
  if (!coverSwipeOffsetX.value && !coverSwipeOffsetY.value) return {};
  return {
    transform: `translate3d(${coverSwipeOffsetX.value}px, ${coverSwipeOffsetY.value}px, 0)`,
    transition: coverSwipeActive.value ? 'none' : 'transform 0.25s cubic-bezier(0.22, 1, 0.36, 1)'
  };
});

const handleCoverTouchStart = (e: TouchEvent) => {
  if (!e.touches.length) return;
  coverTouchStartX.value = e.touches[0].clientX;
  coverTouchStartY.value = e.touches[0].clientY;
  coverSwipeOffsetX.value = 0;
  coverSwipeOffsetY.value = 0;
  coverSwipeActive.value = true;
  suppressNextCoverClick = false;
};

const handleCoverTouchMove = (e: TouchEvent) => {
  if (!coverSwipeActive.value || !e.touches.length) return;
  const dx = e.touches[0].clientX - coverTouchStartX.value;
  const dy = e.touches[0].clientY - coverTouchStartY.value;

  if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.15) {
    coverSwipeOffsetX.value = Math.max(-72, Math.min(72, dx * 0.45));
    coverSwipeOffsetY.value = 0;
    suppressNextCoverClick = true;
  } else if (dy > 14 && dy > Math.abs(dx) * 1.2) {
    coverSwipeOffsetY.value = Math.min(84, dy * 0.45);
    coverSwipeOffsetX.value = 0;
    suppressNextCoverClick = true;
  }
};

const handleCoverTouchEnd = (e: TouchEvent) => {
  if (!coverSwipeActive.value) return;
  coverSwipeActive.value = false;
  const touch = e.changedTouches[0];
  if (touch) {
    const dx = touch.clientX - coverTouchStartX.value;
    const dy = touch.clientY - coverTouchStartY.value;
    if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      suppressNextCoverClick = true;
      triggerHaptic('medium');
      if (dx < 0) {
        playerStore.nextPlay();
      } else {
        playerStore.prevPlay();
      }
    } else if (dy > 90 && dy > Math.abs(dx) * 1.35) {
      suppressNextCoverClick = true;
      closeMusicFull();
    }
  }
  coverSwipeOffsetX.value = 0;
  coverSwipeOffsetY.value = 0;
};

const handleCoverClick = () => {
  if (suppressNextCoverClick) {
    suppressNextCoverClick = false;
    return;
  }
  cycleCoverStyle();
};

// 封面样式循环切换
const cycleCoverStyle = () => {
  const styles = ['record', 'square', 'full'];
  const currentIdx = styles.indexOf(config.value.mobileCoverStyle);
  const nextIdx = (currentIdx + 1) % styles.length;
  config.value.mobileCoverStyle = styles[nextIdx] as 'record' | 'square' | 'full';

  // 添加动画反馈
  const container = document.querySelector('.cover-container');
  if (container) {
    container.classList.add('style-changing');
    setTimeout(() => {
      container.classList.remove('style-changing');
    }, 500);
  }
};

// 进度条统一 Pointer Events 拖拽控制（支持全条任意位置点按与滑动，不与 50ms 定时器抢占）
const isDraggingProgress = ref(false);
const draggingTime = ref(0);
let activePointerId: number | null = null;
let activeProgressEl: HTMLElement | null = null;

const displayTime = computed(() => (isDraggingProgress.value ? draggingTime.value : nowTime.value));

const displayProgressPercent = computed(() => {
  const total = allTime.value > 0 ? allTime.value : 1;
  return Math.min(100, Math.max(0, (displayTime.value / total) * 100));
});

const calcTimeFromPointer = (clientX: number, el: HTMLElement): number => {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || allTime.value <= 0) return 0;
  const percentage = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return percentage * allTime.value;
};

const handleProgressPointerDown = (e: PointerEvent) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const currentSound = audioService.getCurrentSound();
  if (!currentSound || allTime.value <= 0) return;

  e.preventDefault();
  e.stopPropagation();

  const el = e.currentTarget as HTMLElement;
  activeProgressEl = el;
  activePointerId = e.pointerId;
  try {
    el.setPointerCapture(e.pointerId);
  } catch {
    // ignore
  }

  isDraggingProgress.value = true;
  setUserSeeking(true);
  draggingTime.value = calcTimeFromPointer(e.clientX, el);
};

const handleProgressPointerMove = (e: PointerEvent) => {
  if (!isDraggingProgress.value || e.pointerId !== activePointerId || !activeProgressEl) return;
  e.preventDefault();
  e.stopPropagation();
  draggingTime.value = calcTimeFromPointer(e.clientX, activeProgressEl);
};

const finishProgressDrag = (commit: boolean, e?: PointerEvent) => {
  if (!isDraggingProgress.value) return;
  if (e && activePointerId !== null && e.pointerId !== activePointerId) return;

  if (e && activeProgressEl) {
    try {
      if (activeProgressEl.hasPointerCapture(e.pointerId)) {
        activeProgressEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (commit) {
      draggingTime.value = calcTimeFromPointer(e.clientX, activeProgressEl);
    }
  }

  const targetTime = draggingTime.value;
  isDraggingProgress.value = false;
  activePointerId = null;
  activeProgressEl = null;
  setUserSeeking(false);

  if (commit) {
    releaseLyricScroll();
    nowTime.value = targetTime;
    refreshLyricPosition();
    audioService.seek(targetTime);
    void nextTick(centerVisibleLyric);
  }
};

const handleProgressPointerUp = (e: PointerEvent) => {
  e.preventDefault();
  e.stopPropagation();
  finishProgressDrag(true, e);
};

const handleProgressPointerCancel = (e: PointerEvent) => {
  finishProgressDrag(false, e);
};

// 背景相关
const currentBackground = ref('');
const animationFrame = ref<number | null>(null);
const isDark = ref(false);
const config = ref<LyricConfig>({ ...DEFAULT_LYRIC_CONFIG });

// 可见歌词计算（封面/黑胶模式两行迷你歌词：主行=当前句，次行=当前翻译或下一句）
const visibleLyrics = computed(() =>
  getMobileMiniLyricLines(lrcArray.value, nowIndex.value, {
    showTranslation: config.value.showTranslation
  })
);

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

// 设置文字颜色（搭配深邃极光磨砂背景，确保歌词与按钮始终通透清晰）
const setTextColors = (background: string) => {
  const isLightTheme = config.value.theme === 'light';
  const activeColor = isLightTheme ? '#1e293b' : '#ffffff';
  const primaryColor = isLightTheme ? 'rgba(30, 41, 59, 0.62)' : 'rgba(255, 255, 255, 0.66)';

  textColors.value = {
    theme: isLightTheme ? 'light' : 'dark',
    primary: primaryColor,
    active: activeColor
  };
  isDark.value = isLightTheme;

  document.documentElement.style.setProperty(
    '--hover-bg-color',
    getHoverBackgroundColor(isLightTheme)
  );
  document.documentElement.style.setProperty('--text-color-primary', primaryColor);
  document.documentElement.style.setProperty('--text-color-active', activeColor);

  const bgColor = playerStore.playMusic.primaryColor || 'rgba(18, 24, 38, 1)';
  // 仅写入播放器专用变量，切勿覆盖全局 --bg-color，避免污染首页/歌单/设置等浅色页面背景
  document.documentElement.style.setProperty('--player-bg-color', bgColor);

  if (background) {
    if (currentBackground.value) {
      if (animationFrame.value) {
        cancelAnimationFrame(animationFrame.value);
      }
      const result = animateGradient(currentBackground.value, background, (gradient) => {
        currentBackground.value = gradient;
      });
      if (typeof result === 'number') {
        animationFrame.value = result;
      }
    } else {
      currentBackground.value = background;
    }
  }
};

const targetBackground = computed(() => {
  if (config.value.theme !== 'default') {
    return themeMusic[config.value.theme] || props.background;
  }
  return props.background;
});

// 监听目标背景变化并更新文字颜色
watch(
  targetBackground,
  (newBg) => {
    if (newBg) {
      setTextColors(newBg);
    }
  },
  { immediate: true }
);

// 组件卸载时清理动画
onBeforeUnmount(() => {
  unregisterFullLyricBack?.();
  unregisterFullLyricBack = null;
  if (animationFrame.value) {
    cancelAnimationFrame(animationFrame.value);
  }
  if (autoScrollTimer.value) {
    clearTimeout(autoScrollTimer.value);
  }
  finishProgressDrag(false);
});

const { navigateToArtist } = useArtist();

const handleArtistClick = (id: number) => {
  isVisible.value = false;
  navigateToArtist(id);
};

// 播放控制功能
const togglePlay = async () => {
  if (!playMusic.value?.id) return;
  triggerHaptic('light');
  try {
    await playerStore.setPlay({ ...playMusic.value });
  } catch (error) {
    console.error('播放出错:', error);
  }
};

const nextSong = () => {
  triggerHaptic('light');
  playerStore.nextPlay();
};

const prevSong = () => {
  triggerHaptic('light');
  playerStore.prevPlay();
};

const togglePlayMode = () => {
  triggerHaptic('selection');
  togglePlayModeBase();
  showBottomToast(playModeText.value);
};

const closeMusicFull = () => {
  triggerHaptic('light');
  isVisible.value = false;
  playerStore.setMusicFull(false);
};

// 添加对 playMusic.id 的监听，歌曲切换时滚动到顶部
watch(
  () => playMusic.value.id,
  (newId, oldId) => {
    // 只在歌曲真正切换时滚动到顶部
    if (newId !== oldId && newId) {
      isSongChanging.value = true;
      // 延迟滚动，确保 nowIndex 已重置
      setTimeout(() => {
        // 在全屏歌词模式下滚动到顶部
        if (showFullLyrics.value && lyricsScrollerRef.value) {
          lyricsScrollerRef.value.scrollTo({
            top: 0,
            behavior: 'smooth'
          });
        }
        // 在横屏模式下滚动到顶部
        else if (isLandscape.value && landscapeLyricsRef.value) {
          landscapeLyricsRef.value.scrollTo({
            top: 0,
            behavior: 'smooth'
          });
        }
        // 延迟恢复自动滚动，等待歌词数据更新
        setTimeout(() => {
          isSongChanging.value = false;
        }, 300);
      }, 100);
    }
  }
);

let unregisterFullLyricBack: (() => void) | null = null;

// 加载保存的配置
onMounted(() => {
  unregisterFullLyricBack = registerAndroidBackHandler(() => {
    if (playerStore.playListDrawerVisible) {
      playerStore.setPlayListDrawerVisible(false);
      return true;
    }
    if (isVisible.value && showLyricCorrection.value && supportAutoScroll.value) {
      showLyricCorrection.value = false;
      return true;
    }
    if (isVisible.value && showFullLyrics.value && !isLandscape.value) {
      closeFullLyrics();
      return true;
    }
    return false;
  }, 60);

  const savedConfig = localStorage.getItem('music-full-config');
  if (savedConfig) {
    config.value = { ...config.value, ...JSON.parse(savedConfig) };
  }

  // 等待DOM元素渲染完成后初始化歌词滚动
  nextTick(() => {
    if (isVisible.value) {
      // 在横屏模式下
      if (isLandscape.value) {
        setTimeout(() => {
          scrollToCurrentLyric(true, landscapeLyricsRef.value);
        }, 500);
      }
      // 在全屏歌词模式下
      else if (showFullLyrics.value) {
        setTimeout(() => {
          scrollToCurrentLyric(true);
        }, 500);
      }
    }
  });
});

// 当显示状态变化时，更新封面与背景融合效果
watch(isVisible, (newVal) => {
  if (newVal) {
    // 播放器显示时，重新设置背景颜色
    if (targetBackground.value) {
      setTextColors(targetBackground.value);
    }
  } else {
    finishProgressDrag(false);
    closeFullLyrics();
  }
});

// 添加getLrcStyle函数
const { getLrcStyle: originalLrcStyle } = useLyricProgress();

// 修改 getLrcStyle 函数
const getLrcStyle = (index: number) => {
  const colors = textColors.value || getTextColors;
  const originalStyle = originalLrcStyle(index);

  if (index === nowIndex.value) {
    // 当前播放的歌词，使用渐变效果
    // 只有原始样式包含 backgroundImage 时才设置 color: transparent
    // 否则前奏阶段文字会因 transparent 而不可见
    if (originalStyle.backgroundImage) {
      return {
        ...originalStyle,
        backgroundImage: originalStyle.backgroundImage
          .replace(/#ffffff/g, colors.active)
          .replace(/#ffffff8a/g, `${colors.primary}`),
        backgroundClip: 'text',
        WebkitBackgroundClip: 'text',
        color: 'transparent'
      };
    }
    // 当前行但播放时间未到（前奏/间奏），用高亮色显示
    return {
      color: colors.active
    };
  }

  // 非当前播放的歌词，使用普通颜色
  return {
    color: colors.primary
  };
};

// 逐字歌词样式函数
const getWordStyle = (lineIndex: number, _wordIndex: number, word: any) => {
  const colors = textColors.value || getTextColors();
  // 如果不是当前行，返回普通样式
  if (lineIndex !== nowIndex.value) {
    return {
      color: colors.primary,
      transition: 'color 0.3s ease',
      // 重置背景相关属性
      backgroundImage: 'none',
      WebkitTextFillColor: 'initial'
    };
  }

  // 当前行的逐字效果，应用歌词矫正时间
  const currentTime = (nowTime.value + correctionTime.value) * 1000; // 转换为毫秒，确保与word时间单位一致

  // 直接使用绝对时间比较
  const wordStartTime = Number(word?.startTime) || 0; // 单词开始的绝对时间（毫秒）
  const wordDuration = Number(word?.duration) || 0;
  const wordEndTime = wordStartTime + Math.max(0, wordDuration);

  if (wordDuration > 0 && currentTime >= wordStartTime && currentTime < wordEndTime) {
    // 当前正在播放的单词 - 使用渐变进度效果
    const progress = Math.min(Math.max((currentTime - wordStartTime) / wordDuration, 0), 1);
    const progressPercent = Math.round(progress * 100);

    return {
      backgroundImage: `linear-gradient(to right, ${colors.active} 0%, ${colors.active} ${progressPercent}%, ${colors.primary} ${progressPercent}%, ${colors.primary} 100%)`,
      backgroundClip: 'text',
      WebkitBackgroundClip: 'text',
      color: 'transparent',
      WebkitTextFillColor: 'transparent',
      textShadow: `0 0 8px ${colors.active}40`,
      transition: 'all 0.1s ease'
    };
  } else if (currentTime >= wordEndTime && (wordDuration > 0 || currentTime > wordStartTime)) {
    // 已经播放过的单词 - 纯色显示
    return {
      color: colors.active,
      backgroundImage: 'none',
      WebkitTextFillColor: colors.active,
      transition: 'none'
    };
  } else {
    // 还未播放的单词 - 普通状态
    return {
      color: colors.primary,
      backgroundImage: 'none',
      WebkitTextFillColor: colors.primary,
      transition: 'none'
    };
  }
};
</script>

<style scoped lang="scss">
#mobile-drawer-target {
  @apply top-0 left-0 absolute overflow-hidden flex flex-col w-full h-full;
  animation-duration: 300ms;

  .aurora-backdrop {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    pointer-events: none;
    background-color: var(--dyn-primary, #0f1522);
    transition: background-color 0.85s ease;

    .aurora-cover-layer {
      position: absolute;
      inset: -18%;
      background-size: cover;
      background-position: center;
      filter: blur(62px) saturate(1.35) brightness(0.68);
      transform: scale(1.2);
      transition: background-image 0.75s ease, opacity 0.55s ease;
      opacity: 0.58;
    }

    .aurora-base-glow {
      position: absolute;
      inset: -10%;
      background-color: var(--dyn-secondary, #141d30);
      filter: blur(76px);
      opacity: 0.62;
      transition: background-color 0.85s ease, opacity 0.55s ease;
    }

    .aurora-warm-orb {
      position: absolute;
      top: -12%;
      right: -14%;
      width: 72vw;
      height: 72vw;
      border-radius: 9999px;
      background-color: var(--dyn-orb-primary, rgba(255, 194, 46, 0.24));
      filter: blur(66px);
      opacity: 0.44;
      transition: background-color 0.85s ease, opacity 0.55s ease;
    }

    .aurora-sky-orb {
      position: absolute;
      bottom: 6%;
      left: -16%;
      width: 76vw;
      height: 76vw;
      border-radius: 9999px;
      background-color: var(--dyn-orb-secondary, rgba(91, 196, 240, 0.2));
      filter: blur(72px);
      opacity: 0.4;
      transition: background-color 0.85s ease, opacity 0.55s ease;
    }

    &.dynamic-disabled {
      .aurora-base-glow {
        opacity: 0;
      }

      .aurora-warm-orb {
        opacity: 0.14;
      }

      .aurora-sky-orb {
        opacity: 0.12;
      }
    }

    .aurora-scrim {
      position: absolute;
      inset: 0;
      background: linear-gradient(
        180deg,
        rgba(8, 12, 22, 0.44) 0%,
        rgba(8, 12, 22, 0.58) 46%,
        rgba(7, 10, 18, 0.88) 100%
      );
    }
  }

  .audio-meta-pill-row {
    @apply flex items-center justify-center mb-1.5;

    &.landscape-meta-row {
      @apply justify-start mb-2;
    }

    .audio-meta-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 9999px;
      background: rgba(255, 255, 255, 0.12);
      border: 1px solid rgba(255, 255, 255, 0.18);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: rgba(255, 255, 255, 0.92);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.03em;
      line-height: 1.3;

      .audio-meta-icon {
        font-size: 12px;
        color: #ffd147;
      }

      &.source-cache .audio-meta-icon,
      &.source-downloaded .audio-meta-icon,
      &.source-local .audio-meta-icon {
        color: #6ee7b7;
      }

      &.source-lx .audio-meta-icon,
      &.source-unblock .audio-meta-icon,
      &.source-custom .audio-meta-icon {
        color: #7dd3fc;
      }
    }
  }

  .version-diff-hint-row {
    @apply flex items-center justify-center mb-1;

    &.landscape-hint-row {
      @apply justify-start mb-1.5;
    }

    &.is-lyric-top {
      @apply mb-2;
    }

    .version-diff-hint-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 9px;
      border-radius: 9999px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.8);
      font-size: 11px;
      line-height: 1.35;
      cursor: pointer;

      &.is-static {
        cursor: default;
      }
    }
  }

  .top-center-pill {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    top: calc(var(--safe-area-inset-top, 0px) + 22px);
    z-index: 9999;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.16);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    color: rgba(255, 255, 255, 0.9);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    cursor: pointer;

    .pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 9999px;
      background: rgba(255, 255, 255, 0.45);
      transition: all 0.3s ease;

      &.playing {
        background: #ffc83d;
        box-shadow: 0 0 10px rgba(255, 200, 61, 0.9);
      }
    }
  }

  // 通用控制按钮样式
  .main-button {
    @apply flex items-center justify-center cursor-pointer transition-all duration-200 rounded-full;

    i {
      @apply text-2xl;
      color: var(--text-color-active);
    }

    &.play-pause {
      i {
        @apply text-4xl;
      }
    }

    &:hover {
      transform: scale(1.05);
    }

    &:active {
      transform: scale(0.92);
    }
  }

  // 通用进度条样式（整条 44px 宽容触控区 + 拖拽即时跟手无延迟）
  .apple-style-progress {
    @apply relative flex items-center cursor-pointer select-none;
    touch-action: none;
    height: 44px;

    .progress-track {
      @apply relative w-full h-[6px] bg-white bg-opacity-25 rounded-full;
      transition: height 0.15s ease;

      .progress-fill {
        @apply absolute top-0 left-0 h-full rounded-full;
        background: linear-gradient(90deg, #ffd147 0%, #fff3c4 65%, #ffffff 100%);
        box-shadow: 0 0 12px rgba(255, 209, 71, 0.55);
        z-index: 1;
        transition: width 0.08s linear;
        pointer-events: none;
      }

      .progress-thumb {
        @apply absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full bg-white;
        width: 16px;
        height: 16px;
        box-shadow:
          0 0 0 3px rgba(255, 209, 71, 0.4),
          0 2px 10px rgba(0, 0, 0, 0.35);
        z-index: 2;
        transition: transform 0.15s ease-out;
        pointer-events: none;

        &.active {
          transform: translate(-50%, -50%) scale(1.4);
          box-shadow:
            0 0 0 5px rgba(255, 209, 71, 0.45),
            0 0 16px rgba(255, 209, 71, 0.95);
        }

        .thumb-time-bubble {
          position: absolute;
          bottom: 24px;
          left: 50%;
          transform: translateX(-50%);
          padding: 3px 9px;
          border-radius: 9999px;
          background: rgba(15, 23, 42, 0.9);
          border: 1px solid rgba(255, 209, 71, 0.55);
          color: #fde68a;
          font-size: 11px;
          font-weight: 700;
          line-height: 1.3;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
        }
      }
    }

    &.dragging {
      .progress-track {
        height: 8px;

        .progress-fill {
          transition: none;
        }
      }
    }
  }

  // 通用唱片样式
  .record-style-common {
    @apply rounded-full overflow-hidden relative;
    aspect-ratio: 1/1;

    &::before {
      content: '';
      @apply absolute top-0 left-0 w-full h-full rounded-full z-10;
      background: radial-gradient(
        circle at center,
        transparent 38%,
        rgba(0, 0, 0, 0.15) 38%,
        rgba(0, 0, 0, 0.15) 39%,
        rgba(255, 255, 255, 0.1) 39%,
        rgba(255, 255, 255, 0.1) 39.5%,
        rgba(0, 0, 0, 0.08) 39.5%,
        rgba(0, 0, 0, 0.08) 40.5%,
        rgba(0, 0, 0, 0.2) 40.5%,
        rgba(0, 0, 0, 0.2) 41.5%,
        rgba(0, 0, 0, 0.6) 41.5%,
        rgba(0, 0, 0, 0.6) 100%
      );
      pointer-events: none;
      animation: spin 20s linear infinite;
      animation-play-state: running;
    }

    &::after {
      content: '';
      @apply absolute w-6 h-6 rounded-full bg-gray-900 z-20;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.4);
    }

    &.paused {
      &::before,
      &::after {
        animation-play-state: paused;
      }
    }

    .img-wrapper {
      @apply rounded-full overflow-hidden border-solid border-black z-0;
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);

      &::after {
        content: '';
        @apply absolute top-0 left-0 w-full h-full rounded-full z-[2];
        background: linear-gradient(
          135deg,
          rgba(255, 255, 255, 0.05) 0%,
          rgba(255, 255, 255, 0) 50%,
          rgba(0, 0, 0, 0.05) 100%
        );
        pointer-events: none;
      }
    }

    .cover-image {
      @apply w-full h-full rounded-full border-[2px] border-gray-900 object-cover;
      position: relative;
      z-index: 1;
      display: block;
      opacity: 0;
      transition: opacity 0.24s ease-out;
      animation: spin 20s linear infinite;
      animation-play-state: running;

      &.is-loaded {
        opacity: 1;
      }
    }

    &.paused .cover-image {
      animation-play-state: paused;
    }
  }

  // 通用时间显示样式
  .time-info {
    @apply flex justify-between items-center mb-2;

    .current-time,
    .total-time {
      @apply text-sm;
      color: var(--text-color-primary);
      opacity: 0.8;
    }
  }

  // 通用收藏按钮样式
  .favorite-icon {
    @apply cursor-pointer transition-all duration-200;

    i {
      @apply text-xl;
      color: var(--text-color-primary);

      &.favorite {
        @apply text-red-500 !important;
      }
    }

    &:hover {
      transform: scale(1.1);
    }

    &:active {
      transform: scale(0.9);
    }

    &.landscape {
      i {
        @apply text-3xl;
      }
    }
  }

  // 通用歌曲信息样式
  .song-info-common {
    @apply z-[9995];

    .song-title {
      @apply font-bold line-clamp-1;
      color: var(--text-color-active);
    }

    .song-artist {
      @apply font-medium line-clamp-1;
      color: var(--text-color-primary);
      opacity: 0.9;

      .artist-name {
        @apply cursor-pointer;

        &:hover {
          @apply underline;
        }
      }
    }
  }

  // 横屏模式布局
  &.is-landscape {
    .landscape-layout {
      @apply flex flex-row w-full h-full overflow-hidden px-8 gap-4;

      // 左侧区域
      .landscape-left-section {
        @apply h-full flex flex-col items-center justify-center pt-6 pb-6 px-3 relative;
        width: 35%;
        min-width: 320px;
        max-width: 480px;

        // 封面
        .landscape-cover-container {
          @apply flex-shrink-0 mx-auto mb-4 z-[9995];
          width: 85%;
          max-width: 260px;
          min-width: 180px;

          &.record-style {
            @extend .record-style-common;

            .img-wrapper {
              @apply border-[20px];
              width: 90%;
              height: 90%;
            }
          }
        }

        // 左侧进度条
        .landscape-progress-container {
          @apply mt-0 mb-2 px-2 w-full max-w-md;

          .apple-style-progress {
            height: 48px; // 增加高度使更容易点击

            .progress-thumb {
              @apply w-5 h-5;
            }
          }
        }
      }

      // 右侧区域
      .landscape-lyrics-section {
        @apply h-full flex-1 flex flex-col relative;

        // 歌曲信息
        .landscape-song-info {
          @apply flex justify-between items-center pt-5 z-[9995] px-4;
          @extend .song-info-common;

          .song-title {
            @apply text-2xl mb-1;
          }

          .song-artist {
            @apply text-base;
          }
        }

        // 歌词滚动区域
        .landscape-lyrics-scroller {
          @apply h-full w-full overflow-y-auto pt-24 pb-24;
          scroll-behavior: smooth;
          -webkit-overflow-scrolling: touch;
          mask-image: linear-gradient(
            to bottom,
            transparent 5%,
            black 15%,
            black 85%,
            transparent 95%
          );
          -webkit-mask-image: linear-gradient(
            to bottom,
            transparent 5%,
            black 15%,
            black 85%,
            transparent 95%
          );
        }

        // 控制按钮
        .landscape-main-controls {
          @apply fixed bottom-6 right-6 flex items-center z-[10000];

          .main-button {
            @apply mx-2;
            width: 54px;
            height: 54px;
            background-color: rgba(255, 255, 255, 0.15);
            backdrop-filter: blur(8px);
            border-radius: 50%;

            &.play-pause {
              width: 70px;
              height: 70px;
              background-color: rgba(255, 255, 255, 0.25);
            }
          }
        }
      }
    }
  }

  // 竖屏模式布局
  &:not(.is-landscape) {
    .ios-layout-container {
      @apply flex flex-col items-center justify-between w-full h-full;
      padding-top: calc(var(--safe-area-inset-top, 0px) + 52px);
      padding-bottom: calc(var(--safe-area-inset-bottom, 14px) + 188px); // 为控制区域留出空间

      // 封面样式
      .cover-container {
        @apply relative mb-6 transition-all duration-500 border-gray-900 z-[9995];

        &.style-changing {
          animation: styleChange 0.5s ease;
        }

        &.record-style {
          @extend .record-style-common;
          @apply w-72 h-72;

          .img-wrapper {
            @apply border-[40px];
            width: 90%;
            height: 90%;
          }
        }
      }

      // 歌曲信息（现代左文右心排版）
      .song-info {
        @apply flex flex-row items-center justify-between gap-3 mb-4 w-full z-[9995];
        @extend .song-info-common;

        .song-meta-col {
          @apply flex-1 min-w-0 text-left;
        }

        .song-title-container {
          @apply w-full text-left justify-start;

          .song-title {
            @apply text-[22px] font-extrabold tracking-tight text-left max-w-full;
          }
        }

        .song-artist {
          @apply text-[14px] mt-1 mb-0 text-left opacity-75;
        }

        .favorite-pill {
          @apply w-11 h-11 rounded-full flex items-center justify-center flex-shrink-0;
          background: rgba(255, 255, 255, 0.12);
          border: 1px solid rgba(255, 255, 255, 0.15);
          backdrop-filter: blur(12px);
        }

        .ri-heart-3-fill {
          @apply text-xl;
        }
      }
    }

    // 统一控制区域
    .unified-controls {
      @apply fixed bottom-0 left-0 right-0 px-6 pt-4;
      padding-bottom: calc(var(--safe-area-inset-bottom, 14px) + 22px);
      background: linear-gradient(to top, rgba(10, 14, 24, 0.72) 0%, rgba(10, 14, 24, 0) 100%);
      height: auto;
      min-height: 196px;
      pointer-events: auto;
      z-index: 10000 !important;

      .progress-container {
        @apply w-full mb-3;
        padding-inline: var(--player-seek-gutter, 0px);

        .apple-style-progress {
          height: 44px;

          &::before {
            content: '';
            position: absolute;
            inset: 0 -10px;
          }

          .progress-thumb {
            @apply w-4 h-4;
          }
        }
      }

      .control-buttons {
        @apply flex items-center justify-between w-full px-2;

        .side-button {
          @apply w-11 h-11 rounded-full flex items-center justify-center cursor-pointer transition-all duration-200 active:scale-90;

          i {
            @apply text-2xl;
            color: var(--text-color-primary);

            &.intelligence-active {
              color: #ffc533;
            }
          }

          &:hover {
            i {
              color: var(--text-color-active);
            }
          }
        }

        .main-button {
          @apply w-14 h-14;

          i {
            @apply text-3xl;
          }

          &.play-pause {
            @apply w-[68px] h-[68px] rounded-full;
            background: linear-gradient(135deg, #ffd147 0%, #f09000 100%);
            box-shadow:
              0 10px 28px rgba(240, 144, 0, 0.42),
              inset 0 1px 1px rgba(255, 255, 255, 0.45);

            i {
              @apply text-[34px] text-white;
              color: #ffffff;
            }
          }

          &:hover:not(.play-pause) {
            i {
              color: var(--text-color-active);
            }
          }

          &.play-pause:hover {
            filter: brightness(1.06);
          }
        }
      }
    }
  }
}

// 旋转动画
@keyframes spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}

// 加载动画
.loading-overlay {
  @apply absolute top-0 left-0 w-full h-full flex items-center justify-center;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 9999999999;

  .loading-icon {
    font-size: 36px;
    color: white;
    animation: spin 1s linear infinite;
  }
}

// 根据封面样式调整容器布局
#mobile-drawer-target.cover-style-record {
  .ios-layout-container .cover-container {
    @apply mt-4;
  }
}

#mobile-drawer-target.cover-style-full {
  .ios-layout-container {
    @apply pt-0;
  }
}

// 过渡动画
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

@keyframes styleChange {
  0% {
    opacity: 0.7;
    transform: scale(0.95);
  }
  50% {
    opacity: 0.9;
    transform: scale(1.03);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes clickPulse {
  0% {
    opacity: 0.5;
    transform: scale(1);
  }
  50% {
    opacity: 1;
    transform: scale(1.1);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes pulse {
  0% {
    opacity: 0.9;
  }
  50% {
    opacity: 1;
  }
  100% {
    opacity: 0.9;
  }
}

.favorite-icon {
  @apply cursor-pointer transition-all duration-200;

  i {
    @apply text-xl;
    color: var(--text-color-primary);

    &.favorite {
      @apply text-red-500 !important;
    }
  }

  &:hover {
    transform: scale(1.1);
  }

  &:active {
    transform: scale(0.9);
  }

  &.landscape {
    @apply mt-2;
    i {
      @apply text-2xl;
    }
  }
}

// 歌曲标题容器样式
.song-title-container {
  @apply w-full flex items-center justify-start relative;

  .song-title {
    @apply text-left text-[22px] font-extrabold max-w-full truncate;
    color: var(--text-color-active);
  }
}

// 通用歌词样式
.lyric-line {
  @apply cursor-pointer transition-all duration-300 font-medium;
  font-weight: 500;
  letter-spacing: var(--lyric-letter-spacing, 0);
  line-height: var(--lyric-line-height, 1.6);
  color: var(--text-color-primary);
  opacity: 0.8;

  &.no-scroll-tip {
    @apply text-base opacity-60 cursor-default py-2;
    color: var(--text-color-primary);
    font-weight: normal;

    span {
      padding-right: 0;
    }
  }

  span {
    background-clip: text !important;
    -webkit-background-clip: text !important;
  }

  &.now-text {
    @apply font-medium py-4;
    color: var(--text-color-active);
    opacity: 1;
  }

  &.clicked {
    animation: clickPulse 0.3s ease-in-out;
  }

  .translation {
    @apply font-normal opacity-70 mt-1 text-base;
  }

  // 逐字歌词样式
  .word-by-word-lyric {
    @apply flex flex-wrap justify-center;

    .lyric-word {
      @apply inline-block;
      font-weight: inherit;
      font-size: inherit;
      letter-spacing: inherit;
      line-height: inherit;
      cursor: inherit;
      position: relative;
      padding-right: 0 !important;

      &:hover {
        background-color: rgba(255, 255, 255, 0.1);
      }
    }
  }
}

// 全屏歌词相关样式
.lyric-header-button {
  @apply mb-1 flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-3 text-xs font-semibold;
  color: var(--text-color-active);
}

.lyric-correction-panel {
  @apply absolute left-1/2 z-[10001] flex w-max max-w-[calc(100%-16px)] -translate-x-1/2 flex-col gap-1 rounded-2xl bg-slate-900/95 p-2 text-sm text-white shadow-xl;
  top: calc(var(--safe-area-inset-top, 12px) + 62px);

  button {
    @apply min-h-[44px] whitespace-nowrap rounded-lg bg-white/10 px-2 text-xs disabled:opacity-40;
  }
}

.fullscreen-lyrics {
  @apply flex flex-col w-full h-full relative;

  &.light {
    background: linear-gradient(to bottom, #ffffff, #f5f5f5);
  }

  &.dark {
    background: linear-gradient(to bottom, #1a1a1a, #000000);
  }

  .fullscreen-header {
    @apply flex flex-col items-center fixed top-0 left-0 w-full z-10;
    padding-top: calc(var(--safe-area-inset-top, 12px) + 12px);
    padding-bottom: 14px;
    padding-left: 72px;
    padding-right: 72px;
    background: linear-gradient(to bottom, rgba(10, 14, 24, 0.55) 0%, rgba(10, 14, 24, 0) 100%);
    pointer-events: auto;

    .song-title {
      @apply text-lg font-bold text-center mb-0.5 max-w-full line-clamp-1;
      color: var(--text-color-active);
    }

    .artist-name {
      @apply text-xs text-opacity-80 text-center max-w-full line-clamp-1;
      color: var(--text-color-primary);
    }
  }

  .lyrics-scroller {
    @apply flex-1 overflow-y-auto px-4;
    scroll-behavior: smooth;
    -webkit-overflow-scrolling: touch;
    mask-image: linear-gradient(to bottom, transparent 0%, black 12%, black 88%, transparent 100%);
    -webkit-mask-image: linear-gradient(
      to bottom,
      transparent 0%,
      black 12%,
      black 88%,
      transparent 100%
    );
    padding-top: 24px;
    padding-bottom: 200px;
    margin-bottom: calc(var(--safe-area-inset-bottom, 14px) + 168px);
    margin-top: calc(var(--safe-area-inset-top, 12px) + 132px);

    .lyrics-padding-top {
      height: 56px;
      min-height: 56px;
    }

    .lyrics-padding-bottom {
      height: 150px;
      min-height: 150px;
    }

    .lyric-line {
      @apply px-6 py-4 text-center;
      font-size: var(--lyric-font-size, 22px);

      span {
        padding-right: 10px;
      }
    }

    .now-text {
      @apply text-2xl;
    }
  }
}

// 顶部胶囊磨砂控制按钮
.control-btn {
  @apply w-10 h-10 flex items-center justify-center rounded-full cursor-pointer transition-all duration-300 z-[9999] active:scale-90;
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.16);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  top: calc(var(--safe-area-inset-top, 0px) + 18px);

  i {
    @apply text-xl;
    color: var(--text-color-active);
  }

  &.pure-mode {
    background: transparent;
    backdrop-filter: none;

    &:not(:hover) {
      i {
        opacity: 0;
      }
    }
  }

  &:hover {
    background: rgba(126, 121, 121, 0.2);
    i {
      opacity: 1;
    }
  }
}

#mobile-drawer-target {
  // 横屏模式下的歌词样式
  &.is-landscape {
    .landscape-lyrics-section {
      .landscape-lyrics-scroller {
        .lyrics-padding-top {
          height: 30px;
          min-height: 30px;
        }

        .lyrics-padding-bottom {
          height: 100px;
          min-height: 100px;
        }

        .lyric-line {
          @apply px-4 py-3 text-left;
          font-size: 26px;
        }

        .now-text {
          @apply text-3xl;
        }
      }
    }

    .word-by-word-lyric {
      @apply justify-start;
    }
  }

  .unified-controls {
    &.fullscreen-mode {
      background: linear-gradient(to top, rgba(0, 0, 0, 0.8) 0%, rgba(0, 0, 0, 0) 100%);
    }

  }

  .ios-layout-container {
    .lyrics-container {
      @apply w-full flex-grow flex flex-col items-center justify-center mb-4 overflow-hidden cursor-pointer;
      min-height: 58px;

      .lyrics-wrapper {
        @apply w-full flex flex-col items-center justify-center gap-1;

        .lyric-line.mini-lyric-line {
          @apply w-full max-w-full text-center px-1 py-0 transition-all duration-200;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          transform: none;

          &.is-current {
            @apply text-[17px] font-semibold opacity-100;
            color: var(--text-color-active);
            line-height: 1.45;
            min-height: 25px;
          }

          &.is-secondary {
            @apply text-[14px] font-normal opacity-70;
            color: var(--text-color-primary);
            line-height: 1.4;
            min-height: 20px;
          }

          .mini-lyric-text {
            background-clip: border-box !important;
            -webkit-background-clip: border-box !important;
            -webkit-text-fill-color: currentColor;
          }

          .word-by-word-lyric {
            flex-wrap: nowrap;
            overflow: hidden;
          }
        }
      }

      .lyric-word {
        @apply px-[2px];
      }

      .no-lyrics {
        @apply text-center text-base opacity-60;
        color: var(--text-color-primary);
      }
    }
  }
}

.cover-container {
  .cover-placeholder {
    position: absolute;
    inset: 0;
    z-index: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    color: rgba(255, 209, 71, 0.48);
    font-size: 52px;
    transition: opacity 0.24s ease;

    &.is-hidden {
      opacity: 0;
      pointer-events: none;
    }
  }

  // 方形封面样式（圆润大卡 + 播放呼吸感）
  &.square-style {
    @apply w-[82%] max-w-[330px] rounded-[28px] overflow-hidden mt-14 aspect-square;
    box-shadow:
      0 24px 56px rgba(0, 0, 0, 0.45),
      0 0 0 1px rgba(255, 255, 255, 0.16);
    transition: transform 0.45s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.45s ease;

    &.paused {
      transform: scale(0.92);
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.32);
    }

    .img-wrapper {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    }

    .cover-image {
      @apply w-full h-full object-cover;
      position: relative;
      z-index: 1;
      display: block;
      opacity: 0;
      transition: transform 0.3s ease-out, opacity 0.24s ease-out;

      &.is-loaded {
        opacity: 1;
      }

      &:active {
        transform: scale(0.96);
      }
    }
  }

  // 全屏封面样式
  &.full-style {
    @apply w-full max-h-[50vh] relative overflow-hidden;

    .img-wrapper {
      position: relative;
      width: 100%;
      min-height: 220px;
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    }

    &::after {
      content: '';
      position: absolute;
      bottom: 0;
      left: 0;
      right: 0;
      height: 40%;
      background: linear-gradient(
        transparent,
        var(--player-bg-color, rgba(18, 24, 38, 1)) 70%,
        var(--player-bg-color, rgba(18, 24, 38, 1))
      );
      z-index: 2;
      pointer-events: none;
    }

    .cover-image {
      @apply w-full h-auto shadow-lg;
      position: relative;
      z-index: 1;
      display: block;
      opacity: 0;
      transition: opacity 0.24s ease-out;

      &.is-loaded {
        opacity: 1;
      }

      &.full-blend {
        mix-blend-mode: luminosity;
      }
    }
  }
}

.is-dark {
  .square-style {
    @apply shadow-2xl shadow-black/50;
  }
}
</style>
