<template>
  <div
    v-if="notice.visible"
    class="playback-unavailable-notice"
    :class="[
      variant === 'immersive' ? 'is-immersive' : 'is-bar',
      { 'is-timeout': notice.isTimeout }
    ]"
    role="alert"
    aria-live="polite"
    @click.stop
  >
    <div class="notice-main">
      <i
        class="notice-icon"
        :class="notice.isTimeout ? 'ri-time-line' : 'ri-disc-line'"
        aria-hidden="true"
      ></i>
      <span class="notice-text">{{ notice.message }}</span>
    </div>
    <div class="notice-actions">
      <button
        v-if="notice.showRetry"
        type="button"
        class="notice-btn retry-btn"
        :class="{ 'is-primary': notice.retryPrimary }"
        @click.stop="handleRetry"
      >
        <i class="ri-refresh-line" aria-hidden="true"></i>
        <span>{{ t('common.retry') || '重试' }}</span>
      </button>
      <button
        type="button"
        class="notice-btn import-btn"
        :class="notice.importPrimary ? 'is-primary' : 'is-secondary'"
        @click.stop="handleImportLocal"
      >
        <i class="ri-folder-music-line" aria-hidden="true"></i>
        <span>{{ notice.importLabel || '导入本地文件' }}</span>
      </button>
    </div>
    <button
      type="button"
      class="notice-close-btn"
      aria-label="关闭提示"
      @click.stop="playerStore.clearPlaybackStatusBanner()"
    >
      <i class="ri-close-line" aria-hidden="true"></i>
    </button>
  </div>
  <div v-else-if="showProgress && pendingTrack" class="playback-progress" role="status">
    <i :class="offline.isOffline ? 'ri-wifi-off-line' : 'ri-headphone-line'" aria-hidden="true"></i>
    {{ progressText }}
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import { usePlayerStore } from '@/store/modules/player';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import {
  playbackNoticeRegistry,
  resolvePlaybackNoticeModel
} from '@/utils/playbackNoticeState';

withDefaults(
  defineProps<{
    variant?: 'immersive' | 'bar';
  }>(),
  {
    variant: 'immersive'
  }
);

const { t } = useI18n();
const playerStore = usePlayerStore();
const offline = useOfflineAvailabilityStore();
const showProgress = ref(false);
const pendingTrack = computed(() => playerStore.userPlayIntent &&
  (playerStore.isBuffering || playerStore.playMusic?.playLoading)
  ? playerStore.playMusic?.id : null);
watch(pendingTrack, (id, _, onCleanup) => {
  showProgress.value = false;
  if (!id) return;
  const timer = setTimeout(() => { showProgress.value = true; }, 1100);
  onCleanup(() => clearTimeout(timer));
}, { immediate: true });
const progressText = computed(() => {
  if (offline.isOffline) return '等待网络恢复';
  if (!playerStore.playMusic?.playLoading) return '正在缓冲…';
  if (playerStore.playbackPhase === 'retrying') return '正在换源重试…';
  if (playerStore.playbackPhase === 'switching') return '音源响应较慢，正在尝试其他来源…';
  return playerStore.playbackPhase === 'resolving' ? '正在获取音源…' : '正在缓冲…';
});
const notice = computed(() =>
  resolvePlaybackNoticeModel({
    trackId: playerStore.playMusic?.id,
    isBuffering: Boolean(playerStore.isBuffering),
    playLoading: Boolean(playerStore.playMusic?.playLoading),
    banner: playerStore.playbackStatusBanner
  })
);

let unregisterNoticeSurface: (() => void) | null = null;
onMounted(() => {
  unregisterNoticeSurface = playbackNoticeRegistry.mount();
});
onBeforeUnmount(() => {
  unregisterNoticeSurface?.();
  unregisterNoticeSurface = null;
});

const handleImportLocal = () => {
  playerStore.clearPlaybackStatusBanner();
  playerStore.triggerImportLocalFile();
};

const handleRetry = () => {
  const current = playerStore.playMusic;
  if (!current?.id) return;
  playerStore.clearPlaybackStatusBanner();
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
.playback-progress {
  display: flex;
  width: fit-content;
  margin: 0 auto;
  padding: 5px 12px;
  align-items: center;
  gap: 6px;
  border-radius: 999px;
  color: #fff;
  background: rgba(24, 28, 36, 0.86);
  font-size: 12px;
  line-height: 18px;
  pointer-events: none;
}

.playback-unavailable-notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  border-radius: 16px;
  padding: 8px 10px 8px 12px;
  font-size: 12.5px;
  line-height: 1.4;
  pointer-events: auto;
  width: fit-content;
  max-width: min(calc(100vw - 24px), 500px);
  margin: 0 auto;

  &.is-immersive {
    background: rgba(15, 20, 30, 0.78);
    border: 1px solid rgba(255, 197, 51, 0.34);
    color: rgba(255, 255, 255, 0.96);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
  }

  &.is-bar {
    background: rgba(18, 22, 30, 0.92);
    border: 1px solid rgba(255, 197, 51, 0.38);
    color: rgba(255, 255, 255, 0.96);
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.24);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
  }
}

.notice-main {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  flex: 1 1 180px;
  min-width: 0;
}

.notice-icon {
  color: #ffc533;
  font-size: 15px;
  line-height: 1.25;
  margin-top: 1px;
  flex-shrink: 0;
}

.notice-text {
  font-weight: 600;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.notice-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
}

.notice-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 28px;
  padding: 4px 11px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.1;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 0.12s ease, opacity 0.15s ease, background-color 0.15s ease;

  &:active {
    transform: scale(0.95);
  }
}

.retry-btn.is-primary {
  background: linear-gradient(135deg, #ffc533 0%, #f59e0b 100%);
  border: 1px solid rgba(255, 224, 130, 0.72);
  color: #1c1304;
  box-shadow: 0 2px 10px rgba(245, 158, 11, 0.34);

  &:hover {
    filter: brightness(1.05);
  }
}

.import-btn.is-primary {
  background: rgba(255, 197, 51, 0.22);
  border: 1px solid rgba(255, 197, 51, 0.5);
  color: #ffd35c;

  &:hover {
    background: rgba(255, 197, 51, 0.3);
  }
}

.import-btn.is-secondary {
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.22);
  color: rgba(255, 255, 255, 0.92);

  &:hover {
    background: rgba(255, 255, 255, 0.2);
  }
}

.notice-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 9999px;
  color: rgba(255, 255, 255, 0.74);
  flex-shrink: 0;
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease;

  &:hover {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.12);
  }
}

@media (max-width: 520px) {
  .playback-unavailable-notice {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: 8px 6px;
    width: 100%;
    max-width: min(calc(100vw - 24px), 460px);
    padding: 10px 10px 10px 12px;
  }

  .notice-main {
    grid-column: 1;
    grid-row: 1;
    padding-top: 2px;
  }

  .notice-close-btn {
    grid-column: 2;
    grid-row: 1;
  }

  .notice-actions {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-content: flex-start;
    gap: 8px;
  }

  .notice-btn {
    min-height: 30px;
    padding: 5px 12px;
  }
}
</style>
