<template>
  <div class="download-page h-full w-full bg-transparent transition-colors duration-300">
    <n-scrollbar class="h-full">
      <div class="download-content pb-44">
        <!-- Hero Section -->
        <section class="hero-section relative overflow-hidden">
          <!-- Background with Blur -->
          <div class="hero-bg absolute inset-0 -top-20">
            <div
              class="absolute inset-0 bg-gradient-to-br from-sky-300/30 via-amber-200/20 to-transparent blur-3xl opacity-70 dark:opacity-30"
            ></div>
            <div
              class="absolute inset-0 bg-gradient-to-b from-transparent via-[#f6fafd]/80 to-[#f6fafd] dark:via-[#0f141c]/80 dark:to-[#0f141c]"
            ></div>
          </div>

          <!-- Hero Content -->
          <div class="hero-content relative z-10 page-padding-x pt-3 pb-3 md:pt-6 md:pb-6">
            <div class="flex flex-row md:flex-row gap-3 md:gap-5 items-center md:items-end">
              <div class="cover-wrapper relative group flex-shrink-0">
                <div
                  class="cover-container relative w-12 h-12 md:w-36 md:h-36 rounded-2xl md:rounded-[26px] flex items-center justify-center shadow-naiwa-md ring-2 md:ring-4 ring-white/80 dark:ring-white/10"
                  style="background: linear-gradient(135deg, #d7eff9 0%, #fff3c4 100%)"
                >
                  <i class="ri-download-cloud-2-fill text-2xl md:text-5xl text-sky-500" />
                </div>
              </div>

              <div class="info-content min-w-0 flex-1 text-left">
                <div class="badge hidden md:block mb-2">
                  <span
                    class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-sky-400/15 text-sky-600 dark:text-sky-300 text-xs font-bold"
                  >
                    {{ t('download.title') }}
                  </span>
                </div>
                <h1
                  class="text-lg md:text-4xl font-extrabold text-slate-800 dark:text-white tracking-tight truncate"
                >
                  <span class="md:hidden">{{ t('download.title') }}</span>
                  <span class="hidden md:inline">
                    {{
                      tabName === 'downloading'
                        ? t('download.tabs.downloading')
                        : t('download.tabs.downloaded')
                    }}
                  </span>
                </h1>
                <p class="mt-0.5 md:mt-2 text-xs md:text-sm text-slate-500 dark:text-slate-400 truncate">
                  {{
                    tabName === 'downloading'
                      ? t('download.progress.total', { progress: totalProgress.toFixed(1) })
                      : t('download.count', { count: downloadedList.length })
                  }}
                </p>
              </div>
            </div>
          </div>
        </section>

        <!-- Action Bar (Sticky) -->
        <section
          class="action-bar sticky top-0 z-20 page-padding-x py-2.5 md:py-3 bg-[#f6fafd]/85 dark:bg-[#0f141c]/85 backdrop-blur-xl border-b border-sky-100/70 dark:border-white/5"
        >
          <div class="flex flex-wrap items-center gap-2 md:gap-4">
            <!-- Tabs (Segment Control) -->
            <div
              class="flex flex-auto md:flex-none items-center gap-1 md:gap-2 bg-neutral-100 dark:bg-neutral-900 p-1 rounded-xl"
            >
              <button
                v-for="tab in downloadTabs"
                :key="tab"
                type="button"
                class="flex-1 whitespace-nowrap px-2.5 md:px-6 py-1.5 rounded-lg text-sm font-medium transition-all flex items-center justify-center gap-1.5"
                :class="
                  tabName === tab
                    ? 'bg-white dark:bg-neutral-800 text-primary shadow-sm'
                    : 'text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300'
                "
                @click="selectTab(tab)"
                :aria-pressed="tabName === tab"
              >
                <span>{{ t(`download.tabs.${tab}`) }}</span>
                <span
                  v-if="tab === 'downloading' && downloadList.length > 0"
                  class="px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none tabular-nums"
                  :class="
                    hasErrorTasks
                      ? 'bg-red-500/15 text-red-500'
                      : 'bg-primary/15 text-primary'
                  "
                >
                  {{ downloadList.length }}
                </span>
                <span
                  v-else-if="tab === 'downloaded' && downloadedList.length > 0"
                  class="text-[11px] opacity-70 tabular-nums"
                >
                  {{ downloadedList.length }}
                </span>
              </button>
            </div>

            <!-- Right Actions -->
            <div class="ml-auto flex shrink-0 items-center gap-1.5 md:gap-3">
              <button
                v-if="tabName === 'downloaded' && downloadedList.length > 0"
                class="action-btn-pill flex items-center justify-center gap-2 w-10 h-10 md:w-auto md:h-auto md:px-4 md:py-2 rounded-full font-semibold text-sm transition-all hover:bg-red-50 dark:hover:bg-red-900/10 text-red-500 border border-neutral-200 dark:border-neutral-800"
                :aria-label="t('download.clearAll')"
                @click="showClearConfirm = true"
              >
                <i class="ri-delete-bin-line text-lg" />
                <span class="hidden md:inline">{{ t('download.clearAll') }}</span>
              </button>

              <button
                class="action-btn-icon w-10 h-10 rounded-full flex items-center justify-center bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 transition-all"
                :aria-label="t('download.settingsPanel.open')"
                @click="openDownloadPath"
              >
                <i class="ri-folder-open-line text-lg" />
              </button>

              <button
                class="action-btn-icon w-10 h-10 rounded-full flex items-center justify-center bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 transition-all"
                :aria-label="t('download.settingsPanel.title')"
                @click="showSettingsDrawer = true"
              >
                <i class="ri-settings-3-line text-lg" />
              </button>
            </div>
          </div>
        </section>

        <!-- List Section -->
        <section class="list-section page-padding-x mt-4 md:mt-6">
          <!-- Downloading List -->
          <div v-if="tabName === 'downloading'" class="downloading-container">
            <div v-if="downloadList.length === 0" class="empty-state py-20 text-center">
              <i
                class="ri-download-cloud-2-line text-5xl mb-4 text-neutral-200 dark:text-neutral-800"
              />
              <p class="text-neutral-400">{{ t('download.empty.noTasks') }}</p>
            </div>
            <div v-else class="grid grid-cols-1 xl:grid-cols-2 gap-3 md:gap-4">
              <div
                v-for="item in downloadList"
                :key="item.requestId || item.filename"
                class="downloading-item group p-3.5 md:p-4 rounded-2xl bg-neutral-50 dark:bg-neutral-900/50 border border-neutral-100 dark:border-neutral-800/50 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-all"
              >
                <div class="flex items-center gap-3 md:gap-4">
                  <div class="w-12 h-12 rounded-xl overflow-hidden flex-shrink-0">
                    <playlist-cover :src="item.songInfo?.picUrl" size="100y100" compact />
                  </div>
                  <div class="flex-1 min-w-0">
                    <div class="flex items-start justify-between gap-2 mb-2">
                      <div class="min-w-0 flex-1">
                        <div class="text-sm font-bold text-neutral-900 dark:text-white truncate">
                          {{ resolveDownloadItemDisplay(item).title }}
                        </div>
                        <div
                          v-if="resolveDownloadItemDisplay(item).artist"
                          class="text-xs text-neutral-500 dark:text-neutral-400 truncate mt-0.5"
                        >
                          {{ resolveDownloadItemDisplay(item).artist }}
                        </div>
                      </div>
                      <span
                        class="text-xs font-medium flex-shrink-0 whitespace-nowrap"
                        :class="item.status === 'error' ? 'text-red-500' : 'text-primary'"
                      >
                        {{ getStatusText(item) }}
                      </span>
                    </div>
                    <div
                      class="relative h-1.5 bg-neutral-200 dark:bg-neutral-800 rounded-full overflow-hidden"
                    >
                      <div
                        class="absolute inset-y-0 left-0 bg-primary transition-all duration-300"
                        :class="{ 'bg-red-500': item.status === 'error' }"
                        :style="{ width: `${item.progress}%` }"
                      ></div>
                    </div>
                    <div class="flex items-center justify-between mt-2">
                      <span class="text-[10px] text-neutral-400"
                        >{{ formatSize(item.loaded) }} / {{ formatSize(item.total) }}</span
                      >
                      <span class="text-[10px] text-neutral-400"
                        >{{ item.progress.toFixed(1) }}%</span
                      >
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Downloaded List -->
          <div v-else class="downloaded-container">
            <n-spin :show="isLoadingDownloaded">
              <div v-if="downloadedList.length === 0" class="empty-state py-20 text-center">
                <i
                  class="ri-inbox-archive-line text-5xl mb-4 text-neutral-200 dark:text-neutral-800"
                />
                <p class="text-neutral-400">{{ t('download.empty.noDownloaded') }}</p>
                <p class="text-xs text-neutral-500 mt-2">
                  {{ t('download.empty.noDownloadedHint') }}
                </p>
              </div>
              <div v-else class="space-y-2">
                <div
                  v-for="(item, index) in downList"
                  :key="item.path"
                  class="downloaded-item group animate-item p-3 rounded-2xl flex items-center gap-3 md:gap-4 hover:bg-neutral-100 dark:hover:bg-neutral-900 transition-all"
                  :style="{ animationDelay: `${index * 0.03}s` }"
                >
                  <div
                    class="relative w-12 h-12 rounded-xl overflow-hidden shadow-lg flex-shrink-0"
                  >
                    <playlist-cover :src="item.picUrl" size="100y100" compact />
                    <div
                      class="absolute inset-0 z-10 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 transition-all cursor-pointer"
                      @click="handlePlayMusic(item)"
                    >
                      <i class="ri-play-fill text-white text-xl" />
                    </div>
                  </div>

                  <div class="flex-1 min-w-0 cursor-pointer" @click="handlePlayMusic(item)">
                    <!-- 移动端：主标题与歌手分行且去重，避免歌手重复出现 -->
                    <div class="md:hidden min-w-0">
                      <div class="text-sm font-bold text-neutral-900 dark:text-white truncate">
                        {{ resolveDownloadItemDisplay(item).title }}
                      </div>
                      <div class="flex items-center gap-1.5 mt-0.5 text-xs text-neutral-500 dark:text-neutral-400 min-w-0">
                        <span
                          v-if="resolveDownloadItemDisplay(item).artist"
                          class="truncate"
                        >
                          {{ resolveDownloadItemDisplay(item).artist }}
                        </span>
                        <span
                          v-if="resolveDownloadItemDisplay(item).artist"
                          class="opacity-45 flex-shrink-0"
                        >·</span>
                        <span class="flex-shrink-0 tabular-nums">{{ formatSize(item.size) }}</span>
                      </div>
                    </div>

                    <!-- 桌面端：保留原有展示结构 -->
                    <div class="hidden md:block min-w-0">
                      <div class="flex items-center gap-2">
                        <span class="text-sm font-bold text-neutral-900 dark:text-white truncate">{{
                          item.displayName || item.filename
                        }}</span>
                        <span class="text-xs text-neutral-400 flex-shrink-0">{{
                          formatSize(item.size)
                        }}</span>
                      </div>
                      <div class="flex items-center gap-4 mt-1">
                        <span class="text-xs text-neutral-500 truncate max-w-[150px]">{{
                          item.ar?.map((a) => a.name).join(', ')
                        }}</span>
                        <div
                          class="flex items-center gap-1 text-[10px] text-neutral-400 bg-neutral-100 dark:bg-neutral-800 px-2 py-0.5 rounded-full truncate"
                        >
                          <i class="ri-folder-line" />
                          <span class="truncate">{{ shortenPath(item.path) }}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <!-- 移动端：合进单个可访问的更多菜单 -->
                  <div class="flex md:hidden items-center flex-shrink-0" @click.stop>
                    <n-dropdown
                      trigger="click"
                      placement="bottom-end"
                      :z-index="12000"
                      :options="downloadItemMenuOptions"
                      @select="(key) => handleItemMenuSelect(key, item)"
                    >
                      <button
                        type="button"
                        class="w-9 h-9 rounded-full flex items-center justify-center text-neutral-500 dark:text-neutral-300 bg-neutral-100/80 dark:bg-neutral-800/80 hover:text-primary active:scale-95 transition-all"
                        :aria-label="t('download.actions.more')"
                        :title="t('download.actions.more')"
                      >
                        <i class="ri-more-2-fill text-lg" aria-hidden="true" />
                      </button>
                    </n-dropdown>
                  </div>

                  <!-- 桌面端：保留原有三个独立操作按钮 -->
                  <div class="hidden md:flex items-center gap-1 flex-shrink-0">
                    <n-tooltip trigger="hover">
                      <template #trigger>
                        <button
                          type="button"
                          class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary hover:bg-primary/10 transition-all"
                          :aria-label="t('download.path.copy')"
                          @click="copyPath(item.path)"
                        >
                          <i class="ri-file-copy-line" />
                        </button>
                      </template>
                      {{ t('download.path.copy') || '复制路径' }}
                    </n-tooltip>
                    <n-tooltip trigger="hover">
                      <template #trigger>
                        <button
                          type="button"
                          class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-primary hover:bg-primary/10 transition-all"
                          :aria-label="t('download.settingsPanel.open')"
                          @click="openDirectory(item.path)"
                        >
                          <i class="ri-folder-open-line" />
                        </button>
                      </template>
                      {{ t('download.settingsPanel.open') }}
                    </n-tooltip>
                    <n-tooltip trigger="hover">
                      <template #trigger>
                        <button
                          type="button"
                          class="w-8 h-8 rounded-full flex items-center justify-center text-neutral-400 hover:text-red-500 hover:bg-red-500/10 transition-all"
                          :aria-label="t('common.delete')"
                          @click="handleDelete(item)"
                        >
                          <i class="ri-delete-bin-line" />
                        </button>
                      </template>
                      {{ t('common.delete') }}
                    </n-tooltip>
                  </div>
                </div>
              </div>
            </n-spin>
          </div>
        </section>
      </div>
    </n-scrollbar>

    <!-- 删除确认对话框 -->
    <n-modal
      v-model:show="showDeleteConfirm"
      preset="dialog"
      :z-index="12000"
      type="warning"
      :title="t('download.delete.title')"
      :content="
        t('download.delete.message', {
          filename: itemToDelete?.displayName || itemToDelete?.filename
        })
      "
      :positive-text="t('download.delete.confirm')"
      :negative-text="t('download.delete.cancel')"
      @positive-click="confirmDelete"
    />

    <!-- 清空确认对话框 -->
    <n-modal
      v-model:show="showClearConfirm"
      preset="dialog"
      :z-index="12000"
      type="error"
      :title="t('download.clear.title')"
      :content="t('download.clear.message')"
      :positive-text="t('download.clear.confirm')"
      :negative-text="t('download.clear.cancel')"
      @positive-click="clearDownloadRecords"
    />

    <!-- 下载设置抽屉 -->
    <n-drawer v-model:show="showSettingsDrawer" width="min(400px, 92vw)" placement="right" :z-index="12000">
      <n-drawer-content :title="t('download.settingsPanel.title')" closable>
        <div class="download-settings-content space-y-8 py-4">
          <!-- Path Section -->
          <div class="setting-group">
            <h3 class="text-sm font-bold text-neutral-900 dark:text-white mb-2">
              {{ t('download.settingsPanel.path') }}
            </h3>
            <p class="text-xs text-neutral-500 mb-4">{{ t('download.settingsPanel.pathDesc') }}</p>
            <div class="space-y-3">
              <n-input :value="downloadSettings.path" readonly placeholder="Select path..." />
              <div class="flex gap-2">
                <n-button class="flex-1" @click="selectDownloadPath">{{
                  t('download.settingsPanel.select')
                }}</n-button>
                <n-button class="flex-1" @click="openDownloadPath">{{
                  t('download.settingsPanel.open')
                }}</n-button>
              </div>
            </div>
          </div>

          <!-- Save Lyric File -->
          <div class="setting-group">
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-sm font-bold text-neutral-900 dark:text-white">
                  {{ t('download.settingsPanel.saveLyric') }}
                </h3>
                <p class="text-xs text-neutral-500 mt-1">
                  {{ t('download.settingsPanel.saveLyricDesc') }}
                </p>
              </div>
              <n-switch v-model:value="downloadSettings.saveLyric" />
            </div>
          </div>

          <!-- Format Section -->
          <div class="setting-group">
            <h3 class="text-sm font-bold text-neutral-900 dark:text-white mb-2">
              {{ t('download.settingsPanel.fileFormat') }}
            </h3>
            <p class="text-xs text-neutral-500 mb-4">
              {{ t('download.settingsPanel.fileFormatDesc') }}
            </p>

            <div class="space-y-4">
              <div class="flex flex-wrap gap-2">
                <n-button
                  v-for="preset in [
                    { label: 'songArtist', value: '{songName} - {artistName}' },
                    { label: 'artistSong', value: '{artistName} - {songName}' },
                    { label: 'songOnly', value: '{songName}' }
                  ]"
                  :key="preset.label"
                  size="small"
                  :type="downloadSettings.nameFormat === preset.value ? 'primary' : 'default'"
                  @click="downloadSettings.nameFormat = preset.value"
                >
                  {{ t(`download.settingsPanel.presets.${preset.label}`) }}
                </n-button>
              </div>

              <div>
                <p class="text-[10px] text-neutral-400 mb-2 uppercase font-bold">
                  {{ t('download.settingsPanel.separator') }}
                </p>
                <div class="flex items-center gap-2">
                  <n-button
                    v-for="sep in [' - ', '_', ' ']"
                    :key="sep"
                    size="small"
                    :type="downloadSettings.separator === sep ? 'primary' : 'default'"
                    @click="downloadSettings.separator = sep"
                  >
                    {{ sep === ' ' ? 'Space' : sep }}
                  </n-button>
                  <n-input v-model:value="downloadSettings.separator" size="small" class="w-20" />
                </div>
              </div>

              <div>
                <p class="text-[10px] text-neutral-400 mb-2 uppercase font-bold">
                  {{ t('download.settingsPanel.dragToArrange') }}
                </p>
                <div class="space-y-2">
                  <div
                    v-for="(comp, idx) in formatComponents"
                    :key="comp.id"
                    class="flex items-center justify-between p-2 bg-neutral-50 dark:bg-neutral-900 rounded-lg"
                  >
                    <span class="text-xs">{{
                      t(`download.settingsPanel.components.${comp.type}`)
                    }}</span>
                    <div class="flex items-center gap-1">
                      <n-button
                        quaternary
                        circle
                        size="tiny"
                        :disabled="idx === 0"
                        @click="handleMoveUp(idx)"
                        ><i class="ri-arrow-up-s-line"
                      /></n-button>
                      <n-button
                        quaternary
                        circle
                        size="tiny"
                        :disabled="idx === formatComponents.length - 1"
                        @click="handleMoveDown(idx)"
                        ><i class="ri-arrow-down-s-line"
                      /></n-button>
                      <n-button
                        quaternary
                        circle
                        size="tiny"
                        :disabled="formatComponents.length <= 1"
                        @click="removeFormatComponent(idx)"
                        ><i class="ri-close-line"
                      /></n-button>
                    </div>
                  </div>
                  <div class="flex flex-wrap gap-2 mt-2">
                    <n-button
                      v-for="type in ['songName', 'artistName', 'albumName']"
                      :key="type"
                      size="tiny"
                      :disabled="formatComponents.some((c) => c.type === type)"
                      @click="addFormatComponent(type)"
                    >
                      + {{ t(`download.settingsPanel.components.${type}`) }}
                    </n-button>
                  </div>
                </div>
              </div>

              <div
                class="p-3 bg-neutral-50 dark:bg-neutral-900 rounded-xl border border-dashed border-neutral-200 dark:border-neutral-800"
              >
                <p class="text-[10px] text-neutral-400 mb-1 uppercase font-bold">
                  {{ t('download.settingsPanel.preview') }}
                </p>
                <p class="text-sm font-medium text-primary truncate">{{ formatNamePreview }}</p>
              </div>
            </div>
          </div>
        </div>

        <template #footer>
          <n-button type="primary" block @click="saveDownloadSettings">{{
            t('common.save')
          }}</n-button>
        </template>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<script setup lang="ts">
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { type DropdownOption, useMessage } from 'naive-ui';
import { computed, h, onActivated, onDeactivated, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';

import { getMusicDetail } from '@/api/music';
import { createDownloadRecords, type DownloadedItem } from '@/services/downloadRecords';
import { type DownloadItem, useDownloadStatus } from '@/hooks/useDownloadStatus';
import { usePlayerStore } from '@/store/modules/player';
import type { SongResult } from '@/types/music';
import PlaylistCover from '@/components/common/PlaylistCover.vue';
import { getNativeIpc } from '@/utils/androidBridge';
import {
  buildDownloadItemMenuDescriptors,
  createDownloadTabController,
  resolveDownloadItemDisplay,
  type DownloadItemMenuAction,
  type DownloadTab
} from '@/utils/downloadPageHelpers';
import { buildPlaybackMeta } from '@/utils/playbackMeta';
import { resolveSelfHostedCoverUrl } from '@/utils/selfHostedLibrary';

const offlineStore = useOfflineAvailabilityStore();
const nativeIpc = getNativeIpc();

const { t } = useI18n();
const route = useRoute();
const playerStore = usePlayerStore();
const message = useMessage();

const downloadTabs: readonly DownloadTab[] = ['downloading', 'downloaded'];
const { downloadList, lastCompletion } = useDownloadStatus();
const tabController = createDownloadTabController(downloadList.value);
const tabName = ref<DownloadTab>(tabController.getTab());
const selectTab = (tab: DownloadTab) => {
  tabName.value = tabController.select(tab);
};
const syncInitialTabOnEnter = () => {
  tabName.value = tabController.enter(downloadList.value);
};
const hasErrorTasks = computed(() => downloadList.value.some((item) => item.status === 'error'));
const downloadedList = ref<DownloadedItem[]>([]);

const downList = computed(() => downloadedList.value);

const downloadItemMenuOptions = computed<DropdownOption[]>(() =>
  buildDownloadItemMenuDescriptors({
    copyPath: t('download.path.copy'),
    openFolder: t('download.settingsPanel.open'),
    deleteLabel: t('common.delete')
  }).map((entry) => ({
    key: entry.key,
    label: entry.label,
    icon: () =>
      h('i', {
        class:
          entry.key === 'copy-path'
            ? 'ri-file-copy-line'
            : entry.key === 'open-folder'
              ? 'ri-folder-open-line'
              : 'ri-delete-bin-line text-red-500'
      }),
    props: entry.danger ? { style: { color: '#ef4444' } } : undefined
  }))
);

const handleItemMenuSelect = (key: string | number, item: DownloadedItem) => {
  const action = String(key) as DownloadItemMenuAction;
  if (action === 'copy-path') {
    copyPath(item.path);
  } else if (action === 'open-folder') {
    openDirectory(item.path);
  } else if (action === 'delete') {
    handleDelete(item);
  }
};

// 计算总进度
const totalProgress = computed(() => {
  if (downloadList.value.length === 0) return 0;
  const total = downloadList.value.reduce((sum, item) => sum + item.progress, 0);
  return total / downloadList.value.length;
});

// 获取状态文本
const getStatusText = (item: DownloadItem) => {
  switch (item.status) {
    case 'downloading':
      return t('download.status.downloading');
    case 'completed':
      return t('download.status.completed');
    case 'error':
      return t('download.status.failed');
    default:
      return t('download.status.unknown');
  }
};

// 格式化文件大小
const formatSize = (bytes: number) => {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / k ** i).toFixed(1)} ${sizes[i]}`;
};

// 复制文件路径
const copyPath = (path: string) => {
  navigator.clipboard
    .writeText(path)
    .then(() => {
      message.success(t('download.path.copied'));
    })
    .catch((err) => {
      console.error('复制失败:', err);
      message.error(t('download.path.copyFailed'));
    });
};

// 格式化路径
const shortenPath = (path: string) => {
  if (!path) return '';

  // 获取文件名和目录
  const parts = path.split(/[/\\]/);
  const fileName = parts.pop() || '';

  // 如果路径很短，直接返回
  if (path.length < 30) return path;

  // 保留开头的部分目录和结尾的文件名
  if (parts.length <= 2) return path;

  const start = parts.slice(0, 1).join('/');
  const end = parts.slice(-1).join('/');

  return `${start}/.../${end}/${fileName}`;
};

// 获取本地文件URL
const getLocalFilePath = (path: string) => {
  if (!path) return '';
  // 确保URL格式正确
  return `local:///${encodeURIComponent(path)}`;
};

// 打开目录
const openDirectory = (path: string) => {
  nativeIpc?.send('open-directory', path);
};

// 播放音乐
const handlePlayMusic = async (item: DownloadedItem) => {
  try {
    // 先检查文件是否存在
    const fileExists = await nativeIpc?.invoke('check-file-exists', item.path);

    if (!fileExists) {
      message.error(t('download.delete.fileNotFound', { name: item.displayName || item.filename }));
      return;
    }

    const toDownloadedSong = (dlItem: DownloadedItem): SongResult => {
      const songSource = (dlItem.source || 'netease') as SongResult['source'];
      const resolvedCover = resolveSelfHostedCoverUrl({
        picUrl: dlItem.picUrl || '',
        al: dlItem.al as any,
        selfHostedTrack: dlItem.selfHostedTrack
      });
      return {
        id: dlItem.id || 'dl_' + dlItem.path,
        name: dlItem.displayName || dlItem.filename,
        ar:
          dlItem.ar?.map((a) => ({
            id: 0,
            name: a.name,
            picId: 0,
            img1v1Id: 0,
            briefDesc: '',
            picUrl: '',
            img1v1Url: '',
            albumSize: 0,
            alias: [],
            trans: '',
            musicSize: 0,
            topicPerson: 0
          })) || [],
        al: {
          name: dlItem.al?.name || dlItem.filename,
          id: Number(dlItem.al?.id) || 0,
          picUrl: resolvedCover,
          pic: 0,
          picId: 0
        } as any,
        picUrl: resolvedCover,
        dt: Number(dlItem.dt || dlItem.duration || 0) || undefined,
        // 使用本地文件协议
        playMusicUrl: getLocalFilePath(dlItem.path),
        isDownloadedTrack: true,
        playbackMeta: buildPlaybackMeta({
          url: dlItem.path || dlItem.filename,
          isDownloaded: true
        }),
        source: songSource,
        ...(dlItem.selfHostedTrack
          ? {
              selfHostedTrack: {
                ...dlItem.selfHostedTrack,
                serverName: dlItem.selfHostedTrack.serverName || ''
              }
            }
          : {}),
        count: 0
      };
    };

    // 转换下载项为播放所需的歌曲对象，并将全部已下载歌曲加入播放队列
    const song = toDownloadedSong(item);
    if (downloadedList.value.length > 0) {
      playerStore.setPlayList(downloadedList.value.map(toDownloadedSong));
    }

    console.log('开始播放本地音乐:', song.name, '路径:', song.playMusicUrl);

    // 播放歌曲
    // setPlay 同时处理暂停、取消和失败。由播放器事件更新按钮，避免覆盖真实状态。
    const started = await playerStore.setPlay(song);
    if (started === true && playerStore.isPlay && String(playerStore.playMusic.id) === String(song.id)) {
      message.success(t('download.playStarted', { name: item.displayName || item.filename }));
    }
  } catch (error) {
    console.error('播放音乐失败:', error);
    message.error(t('download.playFailed', { name: item.displayName || item.filename }));
  }
};

// 删除相关
const showDeleteConfirm = ref(false);
const itemToDelete = ref<DownloadedItem | null>(null);

// 处理删除点击
const handleDelete = (item: DownloadedItem) => {
  itemToDelete.value = item;
  showDeleteConfirm.value = true;
};

// 确认删除
const confirmDelete = async () => {
  const item = itemToDelete.value;
  if (!item) return;

  try {
    const success = await nativeIpc?.invoke('delete-downloaded-music', item.path);

    if (success) {
      void offlineStore.refresh();
      records.invalidate();
      downloadedList.value = downloadedList.value.filter((i) => i.path !== item.path);
      message.success(t('download.delete.success'));
    } else {
      message.warning(t('download.delete.failed'));
    }
  } catch (error) {
    console.error('Failed to delete music:', error);
    message.warning(t('download.delete.failed'));
  } finally {
    showDeleteConfirm.value = false;
    itemToDelete.value = null;
  }
};

// 清空下载记录相关
const showClearConfirm = ref(false);

// 清空下载记录
const clearDownloadRecords = async () => {
  try {
    const cleared = await nativeIpc?.invoke('clear-downloaded-music');
    if (cleared !== true) throw new Error('Download index was not cleared');
    records.invalidate();
    downloadedList.value = [];
    void refreshDownloadedList();
    void offlineStore.refresh();
    message.success(t('download.clear.success'));
  } catch (error) {
    console.error('Failed to clear download records:', error);
    message.error(t('download.clear.failed'));
  } finally {
    showClearConfirm.value = false;
  }
};

// 添加加载状态
const isLoadingDownloaded = ref(false);

// 格式化歌曲名称，应用用户设置的格式
const formatSongName = (songInfo) => {
  if (!songInfo) return '';

  // 获取格式设置
  const nameFormat = downloadSettings.value.nameFormat || '{songName} - {artistName}';

  // 准备替换变量
  const artistName = songInfo.ar?.map((a) => a.name).join('/') || '未知艺术家';
  const songName = songInfo.name || songInfo.filename || '未知歌曲';
  const albumName = songInfo.al?.name || '未知专辑';

  // 应用自定义格式
  return nameFormat
    .replace(/\{songName\}/g, songName)
    .replace(/\{artistName\}/g, artistName)
    .replace(/\{albumName\}/g, albumName);
};

// 获取已下载音乐列表
const records = createDownloadRecords(
  async () => nativeIpc?.invoke('get-downloaded-music'),
  rows => {
    downloadedList.value = rows.map(item => ({
      ...item,
      displayName: formatSongName(item) || item.filename
    }));
  },
  async ids => (await getMusicDetail(ids)).data.songs,
  () => navigator.onLine !== false
);

let needsRefresh = false;
const refreshDownloadedList = async () => {
  if (isLoadingDownloaded.value) {
    needsRefresh = true;
    return;
  }
  try {
    isLoadingDownloaded.value = true;
    await records.refresh();
  } catch (error) {
    console.warn('Failed to read download index:', error);
    if (tabName.value === 'downloaded') message.warning(t('download.readFailed'));
  } finally {
    isLoadingDownloaded.value = false;
    if (needsRefresh) {
      needsRefresh = false;
      void refreshDownloadedList();
    }
  }
};

watch(
  () => downloadList.value.map((item) => item.status),
  () => {
    tabName.value = tabController.syncWithTasks(downloadList.value);
  }
);

watch(
  () => tabName.value,
  (newVal) => {
    if (newVal) {
      refreshDownloadedList();
    }
  }
);

onMounted(() => {
  syncInitialTabOnEnter();
  void refreshDownloadedList();
});
onActivated(() => {
  syncInitialTabOnEnter();
  void refreshDownloadedList();
});
watch(lastCompletion, (data) => {
  if (!data) return;
  if (data.success) void refreshDownloadedList();
  // 桌面端在发起操作处统一汇总，避免批量下载时逐首重复弹窗。
  if (data.requestId) return;
  if (data.success) {
    message.success(t('download.message.downloadComplete', { filename: data.filename }));
  } else {
    message.error(t('download.message.downloadFailed', { filename: data.filename, error: data.error }));
  }
});

// 下载设置
const showSettingsDrawer = ref(false);
const downloadSettings = ref({
  path: '',
  nameFormat: '{songName} - {artistName}',
  separator: ' - ',
  saveLyric: false
});

// 格式组件（用于拖拽排序）
const formatComponents = ref([
  { id: 1, type: 'songName' },
  { id: 2, type: 'artistName' }
]);

// 处理组件排序
const handleMoveUp = (index: number) => {
  if (index > 0) {
    const temp = formatComponents.value.splice(index, 1)[0];
    formatComponents.value.splice(index - 1, 0, temp);
  }
};

const handleMoveDown = (index: number) => {
  if (index < formatComponents.value.length - 1) {
    const temp = formatComponents.value.splice(index, 1)[0];
    formatComponents.value.splice(index + 1, 0, temp);
  }
};

// 添加新的格式组件
const addFormatComponent = (type: string) => {
  if (!formatComponents.value.some((item) => item.type === type)) {
    formatComponents.value.push({
      id: Date.now(),
      type
    });
  }
};

// 删除格式组件
const removeFormatComponent = (index: number) => {
  formatComponents.value.splice(index, 1);
};

// 监听组件变化更新格式
watch(
  formatComponents,
  (newComponents) => {
    let format = '';
    newComponents.forEach((component, index) => {
      format += `{${component.type}}`;
      if (index < newComponents.length - 1) {
        format += downloadSettings.value.separator;
      }
    });
    downloadSettings.value.nameFormat = format;
  },
  { deep: true }
);

// 监听分隔符变化更新格式
watch(
  () => downloadSettings.value.separator,
  (newSeparator) => {
    if (formatComponents.value.length > 1) {
      // 重新构建格式字符串
      let format = '';
      formatComponents.value.forEach((component, index) => {
        format += `{${component.type}}`;
        if (index < formatComponents.value.length - 1) {
          format += newSeparator;
        }
      });
      downloadSettings.value.nameFormat = format;
    }
  }
);

// 格式名称预览
const formatNamePreview = computed(() => {
  const format = downloadSettings.value.nameFormat;
  return format
    .replace(/\{songName\}/g, '莫失莫忘')
    .replace(/\{artistName\}/g, '香蜜沉沉烬如霜')
    .replace(/\{albumName\}/g, '电视剧原声带');
});

// 选择下载路径
const selectDownloadPath = async () => {
  const result = await nativeIpc?.invoke('select-directory');
  if (result && !result.canceled && result.filePaths.length > 0) {
    downloadSettings.value.path = result.filePaths[0];
  }
};

// 打开下载路径
const openDownloadPath = () => {
  if (downloadSettings.value.path) {
    nativeIpc?.send('open-directory', downloadSettings.value.path);
  } else {
    message.warning(t('download.settingsPanel.noPathSelected'));
  }
};

// 保存下载设置
const saveDownloadSettings = () => {
  // 保存到配置
  nativeIpc?.send(
    'set-store-value',
    'set.downloadPath',
    downloadSettings.value.path
  );
  nativeIpc?.send(
    'set-store-value',
    'set.downloadNameFormat',
    downloadSettings.value.nameFormat
  );
  nativeIpc?.send(
    'set-store-value',
    'set.downloadSeparator',
    downloadSettings.value.separator
  );
  nativeIpc?.send(
    'set-store-value',
    'set.downloadSaveLyric',
    downloadSettings.value.saveLyric
  );

  // 如果是在已下载页面，刷新列表以更新显示
  if (tabName.value === 'downloaded') {
    refreshDownloadedList();
  }

  message.success(t('download.settingsPanel.saveSuccess'));
  showSettingsDrawer.value = false;
};

// 初始化下载设置
const initDownloadSettings = async () => {
  // 获取当前配置
  const path = await nativeIpc?.invoke('get-store-value', 'set.downloadPath');
  const nameFormat = await nativeIpc?.invoke(
    'get-store-value',
    'set.downloadNameFormat'
  );
  const separator = await nativeIpc?.invoke(
    'get-store-value',
    'set.downloadSeparator'
  );
  const saveLyric = await nativeIpc?.invoke(
    'get-store-value',
    'set.downloadSaveLyric'
  );

  downloadSettings.value = {
    path: path || (await nativeIpc?.invoke('get-downloads-path')),
    nameFormat: nameFormat || '{songName} - {artistName}',
    separator: separator || ' - ',
    saveLyric: saveLyric || false
  };

  // 初始化排序组件
  updateFormatComponents();
};

// 根据格式更新组件
const updateFormatComponents = () => {
  // 提取格式中的变量
  const format = downloadSettings.value.nameFormat;
  const matches = Array.from(format.matchAll(/\{(\w+)\}/g));

  if (matches.length === 0) {
    formatComponents.value = [
      { id: 1, type: 'songName' },
      { id: 2, type: 'artistName' }
    ];
    return;
  }

  formatComponents.value = matches.map((match, index) => ({
    id: index + 1,
    type: match[1]
  }));
};

// 监听格式变化更新组件
watch(() => downloadSettings.value.nameFormat, updateFormatComponents);

// 监听命名格式变化，更新已下载文件的显示名称
watch(
  () => downloadSettings.value.nameFormat,
  () => {
    if (downloadedList.value.length > 0) {
      // 更新所有已下载项的显示名称
      downloadedList.value = downloadedList.value.map((item) => ({
        ...item,
        displayName: formatSongName(item) || item.filename
      }));

    }
  }
);

watch(
  () => route.fullPath,
  () => {
    showSettingsDrawer.value = false;
  }
);

onDeactivated(() => {
  records.invalidate();
  showSettingsDrawer.value = false;
});

// 初始化
onMounted(() => {
  initDownloadSettings();
});
</script>

<style lang="scss" scoped>
.download-page {
  position: relative;
}

.hero-section {
  min-height: 76px;
}

@media (min-width: 768px) {
  .hero-section {
    min-height: 220px;
  }
}

.animate-item {
  animation: fadeInUp 0.6s cubic-bezier(0.16, 1, 0.3, 1) backwards;
}

@keyframes fadeInUp {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.action-btn-pill {
  @apply transition-all border-neutral-200 dark:border-neutral-800;
  &:hover:not(:disabled) {
    @apply border-primary/30 bg-primary/5;
  }
}

.action-btn-icon {
  @apply transition-all;
  &:hover {
    @apply scale-110 text-primary bg-primary/10;
  }
}

.downloading-item,
.downloaded-item {
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}
</style>
