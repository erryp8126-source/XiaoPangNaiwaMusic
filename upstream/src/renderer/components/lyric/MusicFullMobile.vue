<template>
  <n-drawer
    v-model:show="isVisible"
    height="100%"
    placement="bottom"
    :style="{ background: config.theme === 'light' ? '#f3f5f8' : '#0f141e' }"
    :to="`#layout-main`"
    :z-index="9998"
  >
    <div
      id="mobile-drawer-target"
      :class="[
        config.theme,
        `cover-style-${config.mobileCoverStyle}`,
        {
          'is-landscape': isLandscape,
          'is-dark': isDark,
          'reduced-motion': settingsStore.effectiveReducedMotion
        }
      ]"
      :style="backdropVars"
    >
      <!-- 封面主导中性通透背景（去除固定暖金/天蓝光斑干扰，兼容亮暗与极浅封面） -->
      <div
        class="aurora-backdrop"
        :class="{ 'dynamic-disabled': !dynamicBackgroundEnabled }"
        aria-hidden="true"
      >
        <div
          v-if="coverRawUrl && dynamicBackgroundEnabled"
          class="aurora-cover-layer"
          :style="{ backgroundImage: `url(${getImgUrl(coverRawUrl, '300y300')})` }"
        ></div>
        <div class="aurora-base-glow"></div>
        <div v-if="dynamicBackgroundEnabled" class="aurora-ambient-wash"></div>
        <div class="aurora-scrim"></div>
      </div>

      <!-- 顶部控制按钮 -->
      <div v-if="playMusic?.playLoading" class="loading-overlay">
        <i class="ri-loader-4-line loading-icon" aria-hidden="true"></i>
      </div>
      <button
        type="button"
        class="control-btn control-btn-close"
        :class="{ 'pure-mode': config.pureModeEnabled }"
        :aria-label="ariaLabels.close"
        @click="closeMusicFull"
      >
        <i class="ri-arrow-down-s-line" aria-hidden="true"></i>
      </button>

      <!-- 右上角统一二级抽屉入口（收拢 EQ / 睡眠定时 / 音源详情 / 缓存清理） -->
      <button
        type="button"
        class="control-btn control-btn-more"
        :class="[
          { 'pure-mode': config.pureModeEnabled },
          { 'has-timer': hasSleepTimerActive }
        ]"
        :aria-label="ariaLabels.more"
        @click="showPlayerSettings = true"
      >
        <span v-if="hasSleepTimerActive" class="timer-chip">
          <i class="ri-timer-line" aria-hidden="true"></i>
          <span class="font-medium tabular-nums">{{ sleepTimerDisplayText }}</span>
        </span>
        <i class="ri-more-2-fill" aria-hidden="true"></i>
      </button>

      <!-- 播放设置弹窗 -->
      <mobile-player-settings v-model:visible="showPlayerSettings" />

      <div
        v-if="showLyricCorrection && supportAutoScroll && (showFullLyrics || isLandscape)"
        id="mobile-lyric-correction"
        class="lyric-correction-panel"
        role="group"
        aria-label="歌词时间微调"
      >
        <div class="correction-header">
          <span class="font-semibold">歌词时间微调</span>
          <output class="tabular-nums">
            {{ correctionTime > 0 ? '提前 ' : correctionTime < 0 ? '延后 ' : '' }}{{
              Math.abs(correctionTime).toFixed(1)
            }} 秒
          </output>
        </div>
        <div class="correction-actions">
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
            <div class="fullscreen-header-actions">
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
            <div class="song-title" :title="playMusic.name">{{ playMusic.name }}</div>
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

          <div class="portrait-meta-stack">
            <!-- 歌曲信息（左文右心，对齐统一轨道） -->
            <div class="song-info song-info-modern">
              <div class="song-meta-col">
                <div class="song-title-container">
                  <h1 class="song-title" :title="playMusic.name">{{ playMusic.name }}</h1>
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
              <button
                type="button"
                class="favorite-icon favorite-pill"
                :aria-label="ariaLabels.favorite"
                :aria-pressed="isFavorite"
                @click="toggleFavorite"
              >
                <i class="ri-heart-3-fill" :class="{ favorite: isFavorite }" aria-hidden="true"></i>
              </button>
            </div>

            <!-- 歌词区域（主行展示当前正在唱的一句，次行展示下一句或当前句翻译） -->
            <div
              class="lyrics-container"
              v-if="!config.hideLyrics"
              role="button"
              tabindex="0"
              :aria-label="ariaLabels.miniLyrics"
              @click="showFullLyricScreen"
              @keydown.enter.prevent="showFullLyricScreen"
              @keydown.space.prevent="showFullLyricScreen"
            >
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
            <div class="flex flex-col flex-1 min-w-0">
              <h1 class="song-title" :title="playMusic.name">{{ playMusic.name }}</h1>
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
            <button
              type="button"
              class="favorite-icon landscape"
              :aria-label="ariaLabels.favorite"
              :aria-pressed="isFavorite"
              @click="toggleFavorite"
            >
              <i class="ri-heart-3-fill" :class="{ favorite: isFavorite }" aria-hidden="true"></i>
            </button>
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

          <!-- 右下角控制按钮 -->
          <div class="landscape-main-controls">
            <button
              type="button"
              class="main-button prev"
              :aria-label="ariaLabels.prev"
              @click="prevSong"
            >
              <i class="ri-skip-back-fill" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="main-button play-pause"
              :aria-label="ariaLabels.playPause"
              @click="togglePlay"
            >
              <i :class="playIcon" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="main-button next"
              :aria-label="ariaLabels.next"
              @click="nextSong"
            >
              <i class="ri-skip-forward-fill" aria-hidden="true"></i>
            </button>
          </div>
        </div>
      </div>

      <!-- 竖屏模式的控制区域（in-flow，绝不遮挡封面或迷你歌词） -->
      <div
        v-if="!isLandscape"
        class="unified-controls"
        :class="{ 'fullscreen-mode': showFullLyrics }"
      >
        <div class="controls-inner">
          <!-- 音源与音质状态胶囊（轻点直接展开二级抽屉查看音源详情） -->
          <div class="notice-slot">
            <playback-unavailable-notice variant="immersive" />
          </div>
          <div v-if="!showFullLyrics && playbackBadgeText" class="audio-meta-pill-row">
            <button
              type="button"
              class="audio-meta-pill cursor-pointer active:scale-95 transition-transform"
              :class="`source-${currentPlaybackMeta?.sourceCategory || 'official'}`"
              @click="showPlayerSettings = true"
            >
              <i class="audio-meta-icon" :class="playbackSourceIcon" aria-hidden="true"></i>
              <span class="audio-meta-text">{{ playbackBadgeText }}</span>
              <i class="ri-arrow-right-s-line text-xs opacity-70" aria-hidden="true"></i>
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

          <!-- 进度条 -->
          <div class="progress-container">
            <div class="time-info">
              <span class="current-time tabular-nums">{{ secondToMinute(displayTime) }}</span>
              <span class="total-time tabular-nums">{{ secondToMinute(allTime) }}</span>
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
                  <div v-if="isDraggingProgress" class="thumb-time-bubble tabular-nums">
                    {{ secondToMinute(displayTime) }}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 控制按钮（中性玻璃主播放键 + 克制无底框次级图标） -->
          <div class="control-buttons">
            <button
              type="button"
              class="side-button"
              :aria-label="ariaLabels.playMode"
              @click="togglePlayMode"
            >
              <i :class="[playModeIcon, { 'intelligence-active': playMode === 3 }]" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="main-button prev"
              :aria-label="ariaLabels.prev"
              @click="prevSong"
            >
              <i class="ri-skip-back-fill" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="main-button play-pause"
              :aria-label="ariaLabels.playPause"
              @click="togglePlay"
            >
              <i :class="playIcon" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="main-button next"
              :aria-label="ariaLabels.next"
              @click="nextSong"
            >
              <i class="ri-skip-forward-fill" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="side-button"
              :aria-label="ariaLabels.playlist"
              @click="showPlaylist"
            >
              <i class="iconfont icon-list" aria-hidden="true"></i>
            </button>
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
import {
  buildMobileBackdropVars,
  computeCenteredLyricScrollTop,
  getMobilePlayerAriaLabels,
  getNextMobileCoverStyle,
  resolveLyricScrollBehavior
} from '@/utils/mobilePlayerPresentation';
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

const backdropVars = computed(() =>
  buildMobileBackdropVars({
    theme: config.value.theme,
    dynamicBackgroundEnabled: dynamicBackgroundEnabled.value,
    palette: dynamicPalette.value
  })
);

const ariaLabels = computed(() =>
  getMobilePlayerAriaLabels({
    isPlaying: play.value,
    isFavorite: isFavorite.value,
    playModeText: playModeText.value,
    hasSleepTimer: hasSleepTimerActive.value,
    sleepTimerText: sleepTimerDisplayText.value,
    songTitle: playMusic.value?.name
  })
);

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
let lyricCenterTimer: number | null = null;
let lyricCenterRaf: number | null = null;
let landscapeResizeObserver: ResizeObserver | null = null;
let lastLandscapeScrollerHeight = 0;

const disconnectLandscapeObserver = () => {
  if (landscapeResizeObserver) {
    landscapeResizeObserver.disconnect();
    landscapeResizeObserver = null;
  }
  lastLandscapeScrollerHeight = 0;
};

const cancelPendingLyricCenter = () => {
  if (lyricCenterRaf !== null) {
    cancelAnimationFrame(lyricCenterRaf);
    lyricCenterRaf = null;
  }
  if (lyricCenterTimer !== null) {
    clearTimeout(lyricCenterTimer);
    lyricCenterTimer = null;
  }
};

const scheduleImmediateLyricCenter = (target: 'landscape' | 'portrait') => {
  cancelPendingLyricCenter();
  nextTick(() => {
    const run = () => {
      if (!isVisible.value) return;
      if (target === 'landscape' && isLandscape.value) {
        scrollToCurrentLyric(true, landscapeLyricsRef.value);
      } else if (target === 'portrait' && !isLandscape.value && showFullLyrics.value) {
        scrollToCurrentLyric(true);
      }
    };
    lyricCenterRaf = requestAnimationFrame(() => {
      lyricCenterRaf = null;
      run();
    });
    lyricCenterTimer = window.setTimeout(() => {
      lyricCenterTimer = null;
      run();
    }, 260);
  });
};

// 监听横屏变化与横屏歌词容器挂载/尺寸展开（确保旋转后 DOM 高度稳定立刻居中）
watch([isLandscape, landscapeLyricsRef], ([newLandscape, scrollerEl]) => {
  disconnectLandscapeObserver();
  if (newLandscape && scrollerEl) {
    if (typeof ResizeObserver !== 'undefined') {
      lastLandscapeScrollerHeight = scrollerEl.clientHeight;
      landscapeResizeObserver = new ResizeObserver(() => {
        const nextHeight = scrollerEl.clientHeight;
        if (
          nextHeight > 0 &&
          nextHeight !== lastLandscapeScrollerHeight &&
          isVisible.value &&
          isLandscape.value &&
          !isTouchScrolling.value
        ) {
          lastLandscapeScrollerHeight = nextHeight;
          scrollToCurrentLyric(true, scrollerEl);
        } else {
          lastLandscapeScrollerHeight = nextHeight;
        }
      });
      landscapeResizeObserver.observe(scrollerEl);
    }
    if (isVisible.value) {
      scheduleImmediateLyricCenter('landscape');
    }
  }
});

// 显示全屏歌词
const showFullLyricScreen = () => {
  showFullLyrics.value = true;
  scheduleImmediateLyricCenter('portrait');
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
    const targetScrollTop = computeCenteredLyricScrollTop({
      containerTop: containerRect.top,
      containerHeight: containerRect.height,
      currentScrollTop: scrollerRef.scrollTop,
      lineTop: lineRect.top,
      lineHeight: lineRect.height,
      maxScrollTop: Math.max(0, scrollerRef.scrollHeight - scrollerRef.clientHeight)
    });
    const behavior = resolveLyricScrollBehavior({
      immediate,
      reducedMotion: settingsStore.effectiveReducedMotion
    });

    if (behavior === 'instant') {
      // 直接赋值 scrollTop，避免 CSS 或浏览器平滑过渡拖慢即时定位
      scrollerRef.scrollTop = targetScrollTop;
    } else {
      scrollerRef.scrollTo({
        top: targetScrollTop,
        behavior: 'smooth'
      });
    }
  } catch (err) {
    console.error('滚动歌词出错:', err);
  }
};

const centerVisibleLyric = (immediate = false) => {
  if (isLandscape.value) {
    scrollToCurrentLyric(immediate, landscapeLyricsRef.value);
  } else if (showFullLyrics.value) {
    scrollToCurrentLyric(immediate);
  }
};

const seekToLyricLine = (index: number) => {
  releaseLyricScroll();
  setAudioTime(index);
  void nextTick(() => centerVisibleLyric(true));
};

// 歌词换行后再滚动，避免每次播放计时更新都打断滚动动画。
watch([nowIndex, lrcArray], () => {
  if (!isSongChanging.value) void nextTick(() => centerVisibleLyric(false));
});

// 当显示状态变化时，触发滚动
watch(showFullLyrics, (newVal) => {
  if (newVal) {
    scheduleImmediateLyricCenter('portrait');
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
        playerStore.manualNextPlay();
      } else {
        playerStore.manualPrevPlay();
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
  config.value.mobileCoverStyle = getNextMobileCoverStyle(config.value.mobileCoverStyle);

  // 轻量切换反馈（省电/减少动态时不触发动画）
  if (settingsStore.effectiveReducedMotion) return;
  const container = document.querySelector('.cover-container');
  if (container) {
    container.classList.add('style-changing');
    setTimeout(() => {
      container.classList.remove('style-changing');
    }, 320);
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
    void nextTick(() => centerVisibleLyric(true));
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

// 设置文字颜色（搭配封面主导通透背景，保证亮/暗主题与极浅封面高对比度）
const setTextColors = (background: string) => {
  const isLightTheme = config.value.theme === 'light';
  const activeColor = isLightTheme ? '#111827' : '#f8fafc';
  const primaryColor = isLightTheme ? 'rgba(17, 24, 39, 0.68)' : 'rgba(248, 250, 252, 0.68)';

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
  cancelPendingLyricCenter();
  disconnectLandscapeObserver();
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
  playerStore.manualNextPlay();
};

const prevSong = () => {
  triggerHaptic('light');
  playerStore.manualPrevPlay();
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
  if (isVisible.value) {
    if (isLandscape.value) {
      scheduleImmediateLyricCenter('landscape');
    } else if (showFullLyrics.value) {
      scheduleImmediateLyricCenter('portrait');
    }
  }
});

// 当显示状态变化时，更新封面与背景融合效果并即时定位歌词
watch(isVisible, (newVal) => {
  if (newVal) {
    // 播放器显示时，重新设置背景颜色
    if (targetBackground.value) {
      setTextColors(targetBackground.value);
    }
    if (isLandscape.value) {
      scheduleImmediateLyricCenter('landscape');
    } else if (showFullLyrics.value) {
      scheduleImmediateLyricCenter('portrait');
    }
  } else {
    cancelPendingLyricCenter();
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
  animation-duration: 260ms;
  background-color: var(--dyn-primary, #0f141e);
  color: var(--text-color-active);

  &.reduced-motion {
    animation: none !important;
    transition: none !important;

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

  // 封面主导通透背景（去除固定暖金/蓝光斑，亮暗与极浅封面均有稳定遮罩）
  .aurora-backdrop {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    pointer-events: none;
    background-color: var(--dyn-primary, #0f141e);
    transition: background-color 0.65s ease;

    .aurora-cover-layer {
      position: absolute;
      inset: -14%;
      background-size: cover;
      background-position: center;
      filter: blur(48px) saturate(1.12);
      transform: scale(1.14);
      opacity: var(--player-cover-opacity, 0.42);
      transition: opacity 0.45s ease;
    }

    .aurora-base-glow {
      position: absolute;
      inset: 0;
      background: linear-gradient(
        160deg,
        var(--dyn-primary, #0f141e) 0%,
        var(--dyn-secondary, #161e2c) 100%
      );
      opacity: 0.72;
      transition: background 0.65s ease, opacity 0.45s ease;
    }

    .aurora-ambient-wash {
      position: absolute;
      inset: 0;
      background: radial-gradient(
        120% 72% at 50% 24%,
        var(--dyn-accent-soft, rgba(148, 163, 184, 0.14)) 0%,
        transparent 72%
      );
      opacity: 0.42;
      transition: opacity 0.45s ease;
    }

    &.dynamic-disabled {
      .aurora-cover-layer,
      .aurora-ambient-wash {
        opacity: 0;
      }
    }

    .aurora-scrim {
      position: absolute;
      inset: 0;
      background: linear-gradient(
        180deg,
        var(--player-scrim-top, rgba(10, 14, 22, 0.48)) 0%,
        var(--player-scrim-mid, rgba(10, 14, 22, 0.62)) 48%,
        var(--player-scrim-bottom, rgba(8, 11, 18, 0.90)) 100%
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
      min-height: 28px;
      padding: 4px 11px;
      border-radius: 9999px;
      background: var(--player-glass-bg);
      border: 1px solid var(--player-glass-border);
      color: var(--text-color-active);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      line-height: 1.25;
      max-width: 100%;

      .audio-meta-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .audio-meta-icon {
        font-size: 12px;
        flex-shrink: 0;
        opacity: 0.9;
      }

      &.source-cache .audio-meta-icon,
      &.source-downloaded .audio-meta-icon,
      &.source-local .audio-meta-icon {
        color: #10b981;
      }

      &.source-lx .audio-meta-icon,
      &.source-unblock .audio-meta-icon,
      &.source-custom .audio-meta-icon {
        color: #38bdf8;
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
      padding: 3px 10px;
      border-radius: 9999px;
      border: 1px solid var(--player-glass-border);
      background: var(--player-glass-bg);
      color: var(--text-color-primary);
      font-size: 11px;
      line-height: 1.35;
      cursor: pointer;
      max-width: 100%;

      &.is-static {
        cursor: default;
      }
    }
  }

  // 通用控制按钮样式（中性玻璃主播放键 + 克制无底框次级图标，触控区 >= 44px）
  .main-button {
    @apply flex items-center justify-center cursor-pointer transition-transform duration-150 rounded-full;
    min-width: 44px;
    min-height: 44px;
    background: transparent;
    border: none;
    color: var(--text-color-active);

    i {
      font-size: 28px;
      color: currentColor;
    }

    &.play-pause {
      background: var(--player-play-bg);
      color: var(--player-play-ink);
      border: 1px solid var(--player-glass-border);
      box-shadow: 0 8px 22px rgba(0, 0, 0, 0.22);

      i {
        font-size: 32px;
        color: currentColor;
      }
    }

    &:hover:not(.play-pause) {
      background: var(--player-glass-hover);
    }

    &:active {
      transform: scale(0.93);
    }
  }

  // 通用进度条（44px 触控热区 + 中性高对比进度条）
  .apple-style-progress {
    @apply relative flex items-center cursor-pointer select-none;
    touch-action: none;
    height: 44px;

    .progress-track {
      @apply relative w-full h-[4px] rounded-full;
      background: var(--player-track-bg);
      transition: height 0.15s ease;

      .progress-fill {
        @apply absolute top-0 left-0 h-full rounded-full;
        background: var(--player-track-fill);
        z-index: 1;
        transition: width 0.08s linear;
        pointer-events: none;
      }

      .progress-thumb {
        @apply absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full;
        width: 12px;
        height: 12px;
        background: var(--player-thumb-bg);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
        z-index: 2;
        transition: transform 0.15s ease-out;
        pointer-events: none;

        &.active {
          transform: translate(-50%, -50%) scale(1.35);
        }

        .thumb-time-bubble {
          position: absolute;
          bottom: 22px;
          left: 50%;
          transform: translateX(-50%);
          padding: 3px 9px;
          border-radius: 9999px;
          background: var(--player-bubble-bg);
          border: 1px solid var(--player-glass-border);
          color: var(--player-bubble-ink);
          font-size: 11px;
          font-weight: 700;
          line-height: 1.3;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.32);
        }
      }
    }

    &.dragging {
      .progress-track {
        height: 6px;

        .progress-fill {
          transition: none;
        }
      }
    }
  }

  // 轻量优雅黑胶唱片样式（减轻原 40px 粗黑边，保留纹理、旋转与暂停）
  .record-style-common {
    @apply rounded-full overflow-hidden relative;
    aspect-ratio: 1 / 1;
    background: radial-gradient(circle at center, #1e222b 0%, #111318 68%, #0a0c10 100%);
    box-shadow:
      0 18px 42px rgba(0, 0, 0, 0.36),
      0 0 0 1px rgba(255, 255, 255, 0.12);

    &::before {
      content: '';
      @apply absolute inset-0 rounded-full z-10;
      background: repeating-radial-gradient(
        circle at center,
        transparent 0,
        transparent 6px,
        rgba(255, 255, 255, 0.03) 6px,
        rgba(255, 255, 255, 0.03) 7px
      );
      pointer-events: none;
      animation: spin 20s linear infinite;
      animation-play-state: running;
    }

    &::after {
      content: '';
      @apply absolute w-5 h-5 rounded-full z-20;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: #111318;
      box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.28);
    }

    &.paused {
      &::before,
      &::after,
      .cover-image {
        animation-play-state: paused;
      }
    }

    .img-wrapper {
      @apply rounded-full overflow-hidden z-0;
      position: absolute;
      inset: 0;
      border-style: solid;
      border-color: #12151c;
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    }

    .cover-image {
      @apply w-full h-full rounded-full object-cover;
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
  }

  .time-info {
    @apply flex justify-between items-center mb-0.5;

    .current-time,
    .total-time {
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: var(--text-color-primary);
    }
  }

  .favorite-icon {
    @apply flex items-center justify-center cursor-pointer transition-transform duration-150;
    min-width: 44px;
    min-height: 44px;
    background: transparent;
    border: none;
    color: var(--text-color-primary);

    i {
      font-size: 22px;
      color: currentColor;

      &.favorite {
        color: #ef4444 !important;
      }
    }

    &:active {
      transform: scale(0.92);
    }
  }

  .song-info-common {
    .song-title {
      @apply font-bold;
      color: var(--text-color-active);
      overflow-wrap: anywhere;
    }

    .song-artist {
      @apply font-medium line-clamp-1;
      color: var(--text-color-primary);

      .artist-name {
        @apply cursor-pointer;

        &:hover {
          @apply underline;
        }
      }
    }
  }

  // 横屏模式布局（左封面+进度 / 右歌词+控制，不重叠不遮挡）
  &.is-landscape {
    .landscape-layout {
      @apply flex flex-row w-full h-full overflow-hidden relative z-[2];
      padding-top: calc(var(--safe-area-inset-top, 0px) + 10px);
      padding-bottom: calc(var(--safe-area-inset-bottom, 0px) + 10px);
      padding-left: calc(var(--safe-area-inset-left, 0px) + 20px);
      padding-right: calc(var(--safe-area-inset-right, 0px) + 20px);
      gap: 20px;

      .landscape-left-section {
        @apply h-full flex flex-col items-center justify-center relative flex-shrink-0;
        width: 38%;
        min-width: 220px;
        max-width: 340px;
        padding-top: 38px;

        .landscape-cover-container {
          @apply flex-shrink-0 mx-auto mb-3;
          width: clamp(128px, 42vh, 210px);

          &.record-style {
            @extend .record-style-common;

            .img-wrapper {
              border-width: 10px;
            }
          }

          &.square-style {
            width: clamp(128px, 42vh, 210px);
            aspect-ratio: 1 / 1;
            border-radius: 18px;
          }

          &.full-style {
            width: 100%;
            height: clamp(130px, 42vh, 210px);
            border-radius: 18px;
          }
        }

        .landscape-progress-container {
          @apply w-full px-1;

          .apple-style-progress {
            height: 44px;
          }
        }
      }

      .landscape-lyrics-section {
        @apply h-full flex-1 min-w-0 min-h-0 flex flex-col relative;

        .landscape-song-info {
          @apply flex justify-between items-center gap-2 flex-shrink-0;
          padding-top: 6px;
          padding-right: 52px;
          @extend .song-info-common;

          .song-title {
            @apply text-xl mb-0.5 line-clamp-1;
          }

          .song-artist {
            @apply text-sm;
          }
        }

        .landscape-lyrics-scroller {
          @apply flex-1 min-h-0 w-full overflow-y-auto;
          -webkit-overflow-scrolling: touch;
          mask-image: linear-gradient(
            to bottom,
            transparent 0%,
            black 10%,
            black 88%,
            transparent 100%
          );
          -webkit-mask-image: linear-gradient(
            to bottom,
            transparent 0%,
            black 10%,
            black 88%,
            transparent 100%
          );

          .lyrics-padding-top {
            height: 45%;
          }

          .lyrics-padding-bottom {
            height: 45%;
          }

          .lyric-line {
            @apply px-2 py-2.5 text-left;
            font-size: 20px;
            overflow-wrap: anywhere;
          }

          .now-text {
            font-size: 22px;
          }
        }

        .landscape-main-controls {
          @apply flex items-center gap-2 flex-shrink-0 self-end pt-1;

          .main-button {
            width: 46px;
            height: 46px;

            &.play-pause {
              width: 54px;
              height: 54px;

              i {
                font-size: 28px;
              }
            }
          }
        }
      }
    }

    .word-by-word-lyric {
      @apply justify-start;
    }
  }

  // 竖屏模式布局（Flex 纵列，封面/歌词与底控天然不重叠）
  &:not(.is-landscape) {
    .ios-layout-container {
      @apply flex flex-col items-center w-full relative z-[2];
      flex: 1;
      min-height: 0;
      overflow: hidden;
      justify-content: space-between;
      padding-top: calc(var(--safe-area-inset-top, 0px) + 64px);
      padding-bottom: 8px;
      gap: clamp(10px, 2vh, 22px);

      .cover-container {
        @apply relative flex-shrink-0 transition-transform duration-300;
        margin-block: auto;

        &.style-changing {
          animation: styleChange 0.3s ease;
        }

        &.record-style {
          @extend .record-style-common;
          width: clamp(192px, min(72vw, 37vh), 304px);

          .img-wrapper {
            border-width: clamp(12px, 3.2vw, 18px);
          }
        }
      }

      .portrait-meta-stack {
        @apply w-full flex flex-col justify-end flex-shrink-0;
        max-width: 440px;
        margin-inline: auto;
        padding-inline: clamp(20px, 6vw, 28px);
        gap: clamp(8px, 1.4vh, 14px);
      }

      .song-info {
        @apply flex flex-row items-center justify-between gap-3 w-full;
        @extend .song-info-common;

        .song-meta-col {
          @apply flex-1 min-w-0 text-left;
        }

        .song-title-container {
          @apply w-full flex items-center justify-start relative;

          .song-title {
            @apply text-left font-extrabold max-w-full line-clamp-2;
            font-size: clamp(19px, 5vw, 23px);
            line-height: 1.25;
            color: var(--text-color-active);
          }
        }

        .song-artist {
          @apply text-[14px] mt-1 mb-0 text-left;
        }

        .favorite-pill {
          @apply rounded-full flex items-center justify-center flex-shrink-0;
          width: 44px;
          height: 44px;
          background: var(--player-glass-bg);
          border: 1px solid var(--player-glass-border);
        }
      }

      .lyrics-container {
        @apply w-full flex flex-col items-center justify-center overflow-hidden cursor-pointer;
        min-height: 50px;
        padding: 4px 0;
        border-radius: 12px;

        &:focus-visible {
          outline: 2px solid var(--player-focus-ring);
          outline-offset: 2px;
        }

        .lyrics-wrapper {
          @apply w-full flex flex-col items-center justify-center gap-1;

          .lyric-line.mini-lyric-line {
            @apply w-full max-w-full text-center px-1 py-0 transition-all duration-200;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            transform: none;

            &.is-current {
              @apply text-[16px] font-semibold opacity-100;
              color: var(--text-color-active);
              line-height: 1.45;
              min-height: 24px;
            }

            &.is-secondary {
              @apply text-[13px] font-normal;
              color: var(--text-color-primary);
              opacity: 0.78;
              line-height: 1.4;
              min-height: 19px;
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
          @apply px-[1px];
        }

        .no-lyrics {
          @apply text-center text-sm opacity-65;
          color: var(--text-color-primary);
        }
      }
    }

    // 统一控制区域（in-flow，与上方封面/歌词/全屏歌词天然零重叠）
    .unified-controls {
      @apply relative w-full flex-shrink-0 z-[10];
      padding-top: 8px;
      padding-bottom: calc(var(--safe-area-inset-bottom, 12px) + 16px);
      background: linear-gradient(
        to top,
        var(--player-controls-fade) 0%,
        transparent 100%
      );
      pointer-events: auto;

      &.fullscreen-mode {
        padding-top: 6px;
        background: linear-gradient(
          to top,
          var(--player-controls-fade) 40%,
          transparent 100%
        );
      }

      .controls-inner {
        @apply w-full;
        max-width: 440px;
        margin-inline: auto;
        padding-inline: clamp(20px, 6vw, 28px);
      }

      .notice-slot {
        @apply empty:hidden mb-1.5;
      }

      .progress-container {
        @apply w-full mb-1.5;
        padding-inline: var(--player-seek-gutter, 0px);
      }

      .control-buttons {
        @apply flex items-center justify-between w-full;

        .side-button {
          @apply flex items-center justify-center rounded-full cursor-pointer transition-transform duration-150 active:scale-90;
          width: 44px;
          height: 44px;
          background: transparent;
          border: none;
          color: var(--text-color-primary);

          i {
            font-size: 22px;
            color: currentColor;

            &.intelligence-active {
              color: #0ea5e9;
            }
          }

          &:hover {
            color: var(--text-color-active);
            background: var(--player-glass-hover);
          }
        }

        .main-button {
          width: 50px;
          height: 50px;

          i {
            font-size: 30px;
          }

          &.play-pause {
            width: 64px;
            height: 64px;

            i {
              font-size: 34px;
            }
          }
        }
      }
    }
  }
}

// 短屏适配（如 360x640）
@media (max-height: 680px) {
  #mobile-drawer-target:not(.is-landscape) {
    .ios-layout-container {
      padding-top: calc(var(--safe-area-inset-top, 0px) + 56px);
      gap: 8px;

      .cover-container.record-style {
        width: clamp(184px, 34vh, 228px);

        .img-wrapper {
          border-width: 11px;
        }
      }

      .cover-container.square-style {
        width: clamp(188px, 35vh, 232px);
        margin-top: 0;
        border-radius: 18px;
      }

      .cover-container.full-style {
        height: clamp(158px, 31vh, 210px);
      }

      .song-info .song-title-container .song-title {
        @apply line-clamp-1;
        font-size: 18px;
      }

      .song-info .song-artist {
        font-size: 13px;
        margin-top: 2px;
      }

      .lyrics-container {
        min-height: 42px;
        padding: 2px 0;
      }
    }

    .unified-controls {
      padding-top: 4px;
      padding-bottom: calc(var(--safe-area-inset-bottom, 8px) + 10px);

      .progress-container {
        margin-bottom: 2px;
      }

      .control-buttons .main-button.play-pause {
        width: 56px;
        height: 56px;

        i {
          font-size: 30px;
        }
      }
    }
  }
}

// 顶部控制按钮（语义化 <button>，>= 44x44px）
.control-btn {
  @apply absolute flex items-center justify-center rounded-full cursor-pointer transition-all duration-200 z-[20] active:scale-90;
  min-width: 44px;
  min-height: 44px;
  height: 44px;
  width: 44px;
  padding: 0;
  background: var(--player-glass-bg);
  border: 1px solid var(--player-glass-border);
  color: var(--text-color-active);
  top: calc(var(--safe-area-inset-top, 0px) + 12px);

  &.control-btn-close {
    left: clamp(14px, 4.5vw, 20px);
  }

  &.control-btn-more {
    right: clamp(14px, 4.5vw, 20px);
    gap: 4px;

    &.has-timer {
      width: auto;
      padding-inline: 10px;
    }

    .timer-chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      font-size: 11px;
      color: var(--text-color-active);
      white-space: nowrap;
    }
  }

  i {
    font-size: 20px;
    color: currentColor;
  }

  &.pure-mode {
    background: transparent;
    border-color: transparent;

    &:not(:hover):not(:focus-visible) {
      i {
        opacity: 0.25;
      }
    }
  }

  &:hover {
    background: var(--player-glass-hover);
  }
}

// 加载遮罩
.loading-overlay {
  @apply absolute inset-0 flex items-center justify-center;
  background-color: rgba(0, 0, 0, 0.35);
  z-index: 40;

  .loading-icon {
    font-size: 34px;
    color: #ffffff;
    animation: spin 1s linear infinite;
  }
}

// 封面样式容器
.cover-container {
  .cover-placeholder {
    position: absolute;
    inset: 0;
    z-index: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    color: rgba(255, 255, 255, 0.35);
    font-size: 48px;
    transition: opacity 0.2s ease;

    &.is-hidden {
      opacity: 0;
      pointer-events: none;
    }
  }

  &.square-style {
    width: clamp(192px, min(78vw, 38vh), 320px);
    aspect-ratio: 1 / 1;
    border-radius: 22px;
    overflow: hidden;
    box-shadow:
      0 20px 44px rgba(0, 0, 0, 0.32),
      0 0 0 1px var(--player-glass-border);
    transition: transform 0.35s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.35s ease;

    &.paused {
      transform: scale(0.95);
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
      transition: opacity 0.22s ease-out;

      &.is-loaded {
        opacity: 1;
      }
    }
  }

  &.full-style {
    width: 100%;
    height: clamp(224px, 45vh, 380px);
    position: relative;
    overflow: hidden;
    -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 58%, transparent 100%);
    mask-image: linear-gradient(to bottom, #000 0%, #000 58%, transparent 100%);

    .img-wrapper {
      position: relative;
      width: 100%;
      height: 100%;
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    }

    .cover-image {
      @apply w-full h-full object-cover;
      object-position: center 25%;
      position: relative;
      z-index: 1;
      display: block;
      opacity: 0;
      transition: opacity 0.22s ease-out;

      &.is-loaded {
        opacity: 1;
      }
    }
  }
}

#mobile-drawer-target.cover-style-full:not(.is-landscape) {
  .ios-layout-container {
    padding-top: 0;

    .cover-container.full-style {
      margin-top: 0;
      margin-bottom: auto;
    }
  }
}

// 通用歌词样式
.lyric-line {
  @apply cursor-pointer transition-colors duration-200 font-medium;
  letter-spacing: var(--lyric-letter-spacing, 0);
  line-height: var(--lyric-line-height, 1.55);
  color: var(--text-color-primary);
  opacity: 0.85;
  overflow-wrap: anywhere;

  &.no-scroll-tip {
    @apply text-sm opacity-65 cursor-default py-2 font-normal;
  }

  span {
    background-clip: text !important;
    -webkit-background-clip: text !important;
  }

  &.now-text {
    @apply font-semibold py-3;
    color: var(--text-color-active);
    opacity: 1;
  }

  .translation {
    @apply font-normal mt-1;
    font-size: 14px;
    color: var(--text-color-primary);
    opacity: 0.82;
    line-height: 1.45;
  }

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
    }
  }
}

// 全屏歌词相关样式（Header / Scroller flex 分层，不挤压不重叠）
.lyric-header-button {
  @apply flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-semibold;
  background: var(--player-glass-bg);
  border: 1px solid var(--player-glass-border);
  color: var(--text-color-active);
}

#mobile-drawer-target:not(.is-landscape) .lyric-correction-panel {
  top: calc(var(--safe-area-inset-top, 0px) + 114px);
}

.lyric-correction-panel {
  @apply absolute left-1/2 z-[30] flex flex-col gap-1.5 rounded-2xl p-2.5 text-sm shadow-xl;
  transform: translateX(-50%);
  width: calc(100% - 24px);
  max-width: 360px;
  top: calc(var(--safe-area-inset-top, 10px) + 62px);
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #f8fafc;

  .correction-header {
    @apply flex items-center justify-between gap-2 px-1;
  }

  .correction-actions {
    @apply flex flex-wrap items-center gap-1.5;
  }

  button {
    @apply min-h-[44px] flex-1 whitespace-nowrap rounded-xl px-2 text-xs font-medium disabled:opacity-40;
    background: rgba(255, 255, 255, 0.12);
    color: #f8fafc;
  }
}

.fullscreen-lyrics {
  @apply flex flex-col w-full relative z-[2];
  flex: 1;
  min-height: 0;
  overflow: hidden;

  .fullscreen-header {
    @apply flex flex-col items-center flex-shrink-0 w-full;
    padding-top: calc(var(--safe-area-inset-top, 0px) + 12px);
    padding-bottom: 10px;
    padding-inline: 66px;

    .fullscreen-header-actions {
      @apply flex items-center justify-center gap-2 mb-1.5;
    }

    .song-title {
      @apply text-base font-bold text-center mb-0.5 max-w-full line-clamp-1;
      color: var(--text-color-active);
    }

    .artist-name {
      @apply text-xs text-center max-w-full line-clamp-1;
      color: var(--text-color-primary);
    }
  }

  .lyrics-scroller {
    @apply flex-1 min-h-0 overflow-y-auto px-4;
    -webkit-overflow-scrolling: touch;
    mask-image: linear-gradient(to bottom, transparent 0%, black 10%, black 88%, transparent 100%);
    -webkit-mask-image: linear-gradient(
      to bottom,
      transparent 0%,
      black 10%,
      black 88%,
      transparent 100%
    );

    .lyrics-padding-top {
      height: 28px;
    }

    .lyrics-padding-bottom {
      height: 48px;
    }

    .lyric-line {
      @apply px-3 py-3 text-center;
      font-size: var(--lyric-font-size, 20px);
    }

    .now-text {
      font-size: 22px;
    }
  }
}

@keyframes spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.22s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

#mobile-drawer-target > .ios-layout-container.fade-leave-active,
#mobile-drawer-target > .fullscreen-lyrics.fade-leave-active {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

@keyframes styleChange {
  0% {
    opacity: 0.78;
    transform: scale(0.96);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}
</style>
