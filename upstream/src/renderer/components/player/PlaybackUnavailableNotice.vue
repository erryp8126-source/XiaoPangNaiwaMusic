<template>
  <div
    v-if="visible"
    class="playback-unavailable-notice"
    :class="variant === 'immersive' ? 'is-immersive' : 'is-bar'"
    role="alert"
    aria-live="polite"
    @click.stop
  >
    <div class="notice-main">
      <i
        class="notice-icon"
        :class="banner.status === 'timeout' ? 'ri-time-line' : 'ri-disc-line'"
        aria-hidden="true"
      ></i>
      <span class="notice-text">{{ banner.message }}</span>
    </div>
    <div class="notice-actions">
      <button
        v-if="banner.status === 'timeout' && playerStore.playMusic?.id"
        type="button"
        class="notice-btn retry-btn"
        @click.stop="handleRetry"
      >
        重试
      </button>
      <button
        type="button"
        class="notice-btn import-btn"
        @click.stop="handleImportLocal"
      >
        <i class="ri-folder-music-line" aria-hidden="true"></i>
        <span>{{ banner.actionLabel || '导入本地文件' }}</span>
      </button>
      <button
        type="button"
        class="notice-close-btn"
        aria-label="关闭提示"
        @click.stop="playerStore.clearPlaybackStatusBanner()"
      >
        <i class="ri-close-line" aria-hidden="true"></i>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { usePlayerStore } from '@/store/modules/player';

withDefaults(
  defineProps<{
    variant?: 'immersive' | 'bar';
  }>(),
  {
    variant: 'immersive'
  }
);

const playerStore = usePlayerStore();
const banner = computed(() => playerStore.playbackStatusBanner);
const visible = computed(
  () =>
    Boolean(playerStore.playMusic?.id) &&
    !playerStore.isBuffering &&
    !playerStore.playMusic?.playLoading &&
    (banner.value.status === 'no-source' || banner.value.status === 'timeout') &&
    Boolean(banner.value.message)
);

const handleImportLocal = () => {
  playerStore.clearPlaybackStatusBanner();
  playerStore.triggerImportLocalFile();
};

const handleRetry = () => {
  const current = playerStore.playMusic;
  if (!current?.id) return;
  void playerStore.handlePlayMusic(
    {
      ...current,
      playMusicUrl: undefined,
      expiredAt: undefined,
      isFirstPlay: true
    },
    true
  );
};
</script>

<style scoped lang="scss">
.playback-unavailable-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-radius: 9999px;
  padding: 6px 8px 6px 12px;
  font-size: 12px;
  line-height: 1.2;
  pointer-events: auto;
  max-width: min(92vw, 460px);
  margin: 0 auto;

  &.is-immersive {
    background: rgba(15, 20, 30, 0.72);
    border: 1px solid rgba(255, 197, 51, 0.32);
    color: rgba(255, 255, 255, 0.94);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
  }

  &.is-bar {
    background: rgba(18, 22, 30, 0.88);
    border: 1px solid rgba(255, 197, 51, 0.36);
    color: rgba(255, 255, 255, 0.96);
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.22);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
  }
}

.notice-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.notice-icon {
  color: #ffc533;
  font-size: 14px;
  flex-shrink: 0;
}

.notice-text {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.notice-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.notice-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 9999px;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 0.12s ease, opacity 0.15s ease;

  &:active {
    transform: scale(0.95);
  }
}

.import-btn {
  background: rgba(255, 197, 51, 0.22);
  border: 1px solid rgba(255, 197, 51, 0.48);
  color: #ffd35c;
}

.retry-btn {
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #ffffff;
}

.notice-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 9999px;
  color: rgba(255, 255, 255, 0.68);
  cursor: pointer;

  &:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.1);
  }
}
</style>
