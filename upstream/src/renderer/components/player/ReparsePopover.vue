<template>
  <n-popover
    trigger="click"
    :z-index="99999999"
    placement="top"
    content-class="music-source-popover"
    raw
    :show-arrow="false"
    :delay="200"
  >
    <template #trigger>
      <n-tooltip trigger="hover" :z-index="9999999">
        <template #trigger>
          <i
            class="iconfont ri-refresh-line"
            :class="{ 'text-green-500': isReparse, 'animate-spin': isReparsing }"
          ></i>
        </template>
        {{ t('player.playBar.reparse') }}
      </n-tooltip>
    </template>
    <div class="reparse-popover bg-light-100 dark:bg-dark-100 p-4 rounded-xl max-w-60">
      <div class="text-base font-medium mb-2">{{ t('player.reparse.title') }}</div>
      <div class="text-sm opacity-70 mb-3">{{ t('player.reparse.desc') }}</div>
      <div
        v-if="!eligibility.eligible && disabledReasonText"
        class="mb-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300"
      >
        {{ disabledReasonText }}
      </div>
      <div class="mb-3 max-h-80 overflow-y-auto">
        <div class="flex flex-col space-y-2">
          <template v-for="(group, groupIndex) in groupedSources" :key="group.key">
            <!-- 分组分隔线 -->
            <div
              v-if="groupIndex > 0"
              class="border-t border-gray-200 dark:border-gray-700 my-1"
            ></div>
            <div
              v-for="source in group.sources"
              :key="source.id"
              class="source-button flex items-center p-2 rounded-lg transition-all duration-200"
              :class="[
                canSelectSource(source)
                  ? 'cursor-pointer bg-light-200 dark:bg-dark-200 hover:bg-light-300 dark:hover:bg-dark-300'
                  : 'opacity-40 cursor-not-allowed bg-light-200 dark:bg-dark-200',
                {
                  'bg-green-50 dark:bg-green-900/20 text-green-500': isCurrentSource(source.id),
                  'opacity-50 cursor-not-allowed': isReparsing && source.available && eligibility.eligible
                }
              ]"
              :aria-disabled="!canSelectSource(source)"
              @click="canSelectSource(source) && handleSourceClick(source)"
            >
              <div
                class="flex items-center justify-center w-6 h-6 mr-3 text-lg"
                :style="{ color: source.color }"
              >
                <i :class="source.icon"></i>
              </div>
              <div class="flex-1 text-sm whitespace-nowrap overflow-hidden text-ellipsis">
                <span>{{ source.label }}</span>
                <n-tooltip v-if="!source.available && source.configHint" trigger="hover">
                  <template #trigger>
                    <i class="ri-information-line text-xs ml-1 opacity-60"></i>
                  </template>
                  {{ t(source.configHint) }}
                </n-tooltip>
              </div>
              <div
                v-if="isReparsing && currentReparsingId === source.id"
                class="w-5 h-5 flex items-center justify-center"
              >
                <i class="ri-loader-4-line animate-spin"></i>
              </div>
              <div
                v-else-if="isCurrentSource(source.id)"
                class="w-5 h-5 flex items-center justify-center"
              >
                <i class="ri-check-line"></i>
              </div>
            </div>
          </template>
        </div>
      </div>
      <!-- 清除自定义音源 -->
      <div
        class="text-red-500 text-sm flex items-center bg-light-200 dark:bg-dark-200 rounded-lg p-2"
        :class="playMusic?.id != null ? 'cursor-pointer' : 'opacity-40 cursor-not-allowed'"
        @click="playMusic?.id != null && clearCustomSource()"
      >
        <div class="flex items-center justify-center w-6 h-6 mr-3 text-lg">
          <i class="ri-close-circle-line"></i>
        </div>
        <div>
          {{ t('player.reparse.clear') }}
        </div>
      </div>
    </div>
  </n-popover>
</template>

<script lang="ts" setup>
import { useMessage } from 'naive-ui';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import { playMusic } from '@/hooks/MusicHook';
import { isManualSourceEnabled } from '@/services/manualSourceSwitch';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import { useSettingsStore } from '@/store';
import { usePlayerStore } from '@/store/modules/player';
import type { LxMusicScriptConfig } from '@/types/lxMusic';
import type { Platform } from '@/types/music';
import { type MusicSourceGroup, useMusicSources } from '@/utils/musicSourceConfig';

type ReparseSourceItem = {
  id: string;
  platform: Platform;
  label: string;
  icon: string;
  color: string;
  group: MusicSourceGroup;
  available: boolean;
  configHint?: string;
  lxScriptId?: string;
};

const playerStore = usePlayerStore();
const settingsStore = useSettingsStore();
const { t } = useI18n();
const message = useMessage();
const { allSources } = useMusicSources();

const configRevision = ref(0);
// 当前选中的音源条目 id（仅反映已确认生效的单曲配置）
const selectedSourceId = ref<string | null>(null);

const isReparsing = computed(() => Boolean(playerStore.manualSourceSwitchState?.isSwitching));
const currentReparsingId = computed(
  () => playerStore.manualSourceSwitchState?.switchingSourceId || null
);

const eligibility = computed(() => {
  void configRevision.value;
  void playMusic.value?.id;
  void playMusic.value?.playMusicUrl;
  void playerStore.play;
  void playerStore.isPlay;
  void playerStore.userPlayIntent;
  return playerStore.getManualSourceSwitchEligibility(undefined, undefined, settingsStore.setData);
});

const disabledReasonText = computed(() => {
  switch (eligibility.value.reason) {
    case 'paused':
      return t('player.reparse.pausedHint');
    case 'offline':
      return t('player.reparse.offlineHint');
    case 'android-cache-isolation-unsupported':
      return t('player.reparse.androidUnsupportedHint');
    case 'bilibili-unsupported':
      return t('player.reparse.bilibiliNotSupported');
    case 'no-track':
      return '';
    default:
      return eligibility.value.message || t('player.reparse.unsupportedTrack');
  }
});

const isReparse = computed(() => selectedSourceId.value !== null);

const canSelectSource = (source: ReparseSourceItem) =>
  Boolean(source.available && eligibility.value.eligible && !isReparsing.value);

// 构建重解析音源列表：仅标记已启用且可安全解析的单个来源为可用
const reparseSourceList = computed<ReparseSourceItem[]>(() => {
  const result: ReparseSourceItem[] = [];
  for (const source of allSources.value) {
    if (source.key === 'lxMusic') {
      const scripts: LxMusicScriptConfig[] = (settingsStore.setData.lxMusicScripts || []).filter(
        (script: LxMusicScriptConfig) => script && script.enabled !== false && Boolean(script.script)
      );
      for (const script of scripts) {
        const status = isManualSourceEnabled('lxMusic', settingsStore.setData, script.id);
        result.push({
          id: `lxMusic:${script.id}`,
          platform: 'lxMusic',
          label: script.name,
          icon: source.icon,
          color: source.color,
          group: source.group,
          available: status.enabled,
          configHint: status.enabled ? undefined : 'player.reparse.sourceDisabledHint',
          lxScriptId: script.id
        });
      }
      // 没有导入任何脚本时显示占位
      if (scripts.length === 0) {
        result.push({
          id: 'lxMusic',
          platform: 'lxMusic',
          label: 'lxMusic',
          icon: source.icon,
          color: source.color,
          group: source.group,
          available: false,
          configHint: 'settings.playback.lxMusic.scripts.notConfigured'
        });
      }
    } else {
      const status = isManualSourceEnabled(source.key, settingsStore.setData);
      const available = source.available && status.enabled;
      result.push({
        id: source.key,
        platform: source.key,
        label: source.key,
        icon: source.icon,
        color: source.color,
        group: source.group,
        available,
        configHint: !source.available
          ? source.configHint
          : !status.enabled
            ? 'player.reparse.sourceDisabledHint'
            : undefined
      });
    }
  }
  return result;
});

// 按分组排列音源
const GROUP_ORDER: MusicSourceGroup[] = ['unblock', 'extended', 'plugin'];

const groupedSources = computed(() => {
  return GROUP_ORDER.map((groupKey) => ({
    key: groupKey,
    sources: reparseSourceList.value.filter((s) => s.group === groupKey)
  })).filter((g) => g.sources.length > 0);
});

// 检查音源条目是否被选中
const isCurrentSource = (sourceId: string) => {
  return selectedSourceId.value === sourceId;
};

// 初始化选中的音源（仅读取已生效的配置，绝不提前写入）
const initSelectedSources = () => {
  const songId = playMusic.value?.id;
  if (songId == null || String(songId).trim() === '') {
    selectedSourceId.value = null;
    return;
  }
  const config = SongSourceConfigManager.getConfig(songId);

  if (config && config.sources.length > 0) {
    const platform = config.sources[0];
    if (platform === 'lxMusic') {
      const scriptId = config.lxScriptId || settingsStore.setData.activeLxMusicApiId;
      selectedSourceId.value = scriptId ? `lxMusic:${scriptId}` : null;
    } else {
      selectedSourceId.value = platform;
    }
  } else {
    selectedSourceId.value = null;
  }
};

// 清除自定义音源（安全支持字符串 ID，不擅自开始播放）
const clearCustomSource = () => {
  const cleared = playerStore.clearManualSourceOverride();
  if (!cleared) return;
  configRevision.value += 1;
  selectedSourceId.value = null;
  message.success(t('player.reparse.cleared'));
};

// 点击音源条目：先验证新链接并原位续播，确认成功后才更新状态和提示
const handleSourceClick = async (source: ReparseSourceItem) => {
  if (!canSelectSource(source)) return;
  try {
    const result = await playerStore.reparseCurrentSong(
      source.platform,
      false,
      source.lxScriptId ? { lxScriptId: source.lxScriptId } : undefined
    );

    if (result.outcome === 'switched') {
      configRevision.value += 1;
      initSelectedSources();
      message.success(t('player.reparse.switched'));
    } else if (result.outcome === 'failed') {
      initSelectedSources();
      message.error(result.message || t('player.reparse.failedKeptOriginal'));
    } else if (result.outcome === 'unavailable') {
      message.warning(result.message || t('player.reparse.unsupportedTrack'));
    }
  } catch (error) {
    console.error('切源失败:', error instanceof Error ? error.message : error);
    initSelectedSources();
    message.error(t('player.reparse.failedKeptOriginal'));
  }
};

// 监听歌曲ID变化，初始化音源设置
watch(
  () => playMusic.value?.id,
  () => {
    initSelectedSources();
  },
  { immediate: true }
);
</script>

<style lang="scss" scoped>
.music-source-popover {
  @apply w-64 rounded-xl overflow-hidden;
}

@keyframes spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}

.animate-spin {
  animation: spin 1s linear infinite;
}

.source-button {
  &:hover:not(.opacity-50):not(.opacity-40) {
    @apply transform -translate-y-0.5 shadow-sm;
  }
}

.iconfont {
  @apply text-2xl mx-3;
}
</style>
