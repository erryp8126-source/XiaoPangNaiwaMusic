<template>
  <div v-if="isComponent ? favoriteSongs.length : true" class="favorite-page h-full flex flex-col">
    <!-- Header Section -->
    <div
      class="flex items-center justify-between px-6 py-4 flex-shrink-0"
      :class="setAnimationClass('animate__fadeInLeft')"
    >
      <div class="flex items-center gap-4">
        <div>
          <h2 class="text-2xl font-bold text-gray-900 dark:text-white">
            {{ t('favorite.title') }}
          </h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            {{ t('favorite.count', { count: favoriteList.length }) }}
          </p>
        </div>
      </div>

      <div v-if="!isComponent && isElectron" class="flex items-center gap-3">
        <template v-if="!isSelecting">
          <!-- Sort Controls -->
          <div class="flex items-center bg-gray-100 dark:bg-neutral-800 rounded-full p-1 h-9">
            <button
              v-for="isDesc in [true, false]"
              :key="String(isDesc)"
              class="px-3 h-full rounded-full text-xs font-medium transition-all duration-300 flex items-center gap-1"
              :class="
                isDescending === isDesc
                  ? 'bg-white dark:bg-neutral-700 text-gray-900 dark:text-white shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              "
              @click="toggleSort(isDesc)"
            >
              <i class="text-sm" :class="isDesc ? 'ri-sort-desc' : 'ri-sort-asc'"></i>
              {{ isDesc ? t('favorite.descending') : t('favorite.ascending') }}
            </button>
          </div>

          <button
            class="h-9 px-4 rounded-full bg-primary/10 hover:bg-primary text-primary hover:text-white text-xs font-medium transition-all duration-300 flex items-center gap-1.5"
            @click="startSelect"
          >
            <i class="ri-checkbox-multiple-line text-sm"></i>
            {{ t('favorite.batchDownload') }}
          </button>
        </template>

        <!-- Selection Controls -->
        <div
          v-else
          class="flex items-center gap-3 bg-white dark:bg-neutral-800 shadow-sm rounded-full px-4 py-1.5 border border-gray-100 dark:border-neutral-700 h-9"
        >
          <n-checkbox
            :checked="isAllSelected"
            :indeterminate="isIndeterminate"
            size="small"
            @update:checked="handleSelectAll"
          >
            <span class="text-xs">{{ t('common.selectAll') }}</span>
          </n-checkbox>
          <div class="h-3 w-px bg-gray-200 dark:bg-neutral-700 mx-1"></div>
          <div class="flex items-center gap-2">
            <button
              class="h-6 px-3 rounded-full bg-primary text-white text-xs font-medium hover:bg-primary-dark transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
              :disabled="selectedSongs.length === 0 || isDownloading"
              @click="handleBatchDownload"
            >
              <i class="ri-download-line"></i>
              {{ t('favorite.download', { count: selectedSongs.length }) }}
            </button>
            <button
              class="h-6 px-3 rounded-full bg-gray-100 dark:bg-neutral-700 text-gray-600 dark:text-gray-300 text-xs font-medium hover:bg-gray-200 dark:hover:bg-neutral-600 transition-colors"
              @click="cancelSelect"
            >
              {{ t('common.cancel') }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Main Content -->
    <div class="flex-grow min-h-0 px-2" :class="setAnimationClass('animate__bounceInRight')">
      <n-scrollbar ref="scrollbarRef" class="h-full pr-1 md:pr-4" @scroll="handleScroll">
        <div
          v-if="favoriteList.length === 0"
          class="h-full flex flex-col items-center justify-center text-slate-400"
        >
          <div
            class="w-24 h-24 rounded-full bg-amber-50 dark:bg-slate-800 flex items-center justify-center mb-4"
          >
            <i class="ri-heart-3-line text-4xl text-amber-300 dark:text-slate-600"></i>
          </div>
          <p>{{ t('favorite.emptyTip') }}</p>
        </div>

        <div v-else class="space-y-1 pb-40" :class="{ 'max-w-[400px]': isComponent }">
          <template v-for="(song, index) in favoriteSongs" :key="song.playMusicUrl || song.id">
            <div
              v-if="song.playMusicUrl && unavailableFiles.has(song.playMusicUrl)"
              class="flex items-center justify-between gap-3 p-3"
            >
              <div class="min-w-0">
                <div class="truncate">{{ song.name }}</div>
                <div class="text-sm text-neutral-500">本地文件已失效，请检查文件位置或重新扫描</div>
              </div>
              <button class="shrink-0 p-2" @click="favoriteStore.removeFromFavorite(song.id, song)">
                取消喜欢
              </button>
            </div>
            <song-item v-else
              :item="song"
              :favorite="false"
              :show-origin="showOrigin"
              class="rounded-xl hover:bg-gray-100 dark:hover:bg-neutral-800 transition-colors"
              :class="[
                setAnimationClass('animate__bounceInLeft'),
                { '!bg-primary/10': selectedSongs.includes(song.id as number) }
              ]"
              :style="getItemAnimationDelay(index)"
              :selectable="isSelecting"
              :selected="selectedSongs.includes(song.id as number)"
              @play="handlePlay"
              @select="handleSelect"
            />
          </template>

          <div v-if="isComponent" class="pt-4 text-center">
            <n-button text type="primary" @click="handleMore">
              {{ t('common.viewMore') }} <i class="ri-arrow-right-s-line ml-1"></i>
            </n-button>
          </div>

          <!-- Loading Skeletons -->
          <div v-if="loading" class="space-y-2 pt-2">
            <div
              v-for="i in 5"
              :key="i"
              class="flex items-center gap-4 rounded-xl p-2 animate-pulse"
            >
              <div class="h-12 w-12 rounded-xl bg-gray-200 dark:bg-neutral-800"></div>
              <div class="flex-1 space-y-2">
                <div class="h-4 w-1/3 rounded bg-gray-200 dark:bg-neutral-800"></div>
                <div class="h-3 w-1/4 rounded bg-gray-200 dark:bg-neutral-800"></div>
              </div>
            </div>
          </div>

          <div v-if="noMore" class="text-center py-8 text-sm text-gray-400 dark:text-gray-500">
            {{ t('common.noMore') }}
          </div>
        </div>
      </n-scrollbar>
      <play-bottom />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import { getMusicDetail } from '@/api/music';
import PlayBottom from '@/components/common/PlayBottom.vue';
import SongItem from '@/components/common/SongItem.vue';
import { useDownload } from '@/hooks/useDownload';
import { usePlayerStore } from '@/store';
import { useFavoriteStore } from '@/store/modules/favorite';
import { usePlayHistoryStore } from '@/store/modules/playHistory';
import type { SongResult } from '@/types/music';
import { getNativeIpc } from '@/utils/androidBridge';
import { isElectron, setAnimationClass, setAnimationDelay } from '@/utils';
import { resolveSelfHostedCoverUrl } from '@/utils/selfHostedLibrary';

const { t } = useI18n();
const playerStore = usePlayerStore();
const favoriteStore = useFavoriteStore();
const playHistoryStore = usePlayHistoryStore();
// 文件记录与线上 ID 分开，避免把纯数字文件哈希请求到网易云。
const favoriteList = computed(() => [
  ...playerStore.favoriteList,
  ...favoriteStore.deviceFavorites
]);
const unavailableFiles = ref(new Set<string>());
const checkLocalFiles = async (songs: SongResult[], requestId: number) => {
  const ipc = getNativeIpc();
  if (!ipc) return;
  const unavailable = new Set(unavailableFiles.value);
  for (const song of songs) {
    if (requestId !== favoriteRequestId) return;
    const url = song.playMusicUrl;
    if (!url?.startsWith('local:///')) continue;
    try {
      const exists = await ipc.invoke('check-file-exists', decodeURIComponent(url.slice(9)));
      if (exists === false) unavailable.add(url);
      if (exists === true) unavailable.delete(url);
    } catch {
      // 没有文件访问权限不代表文件已删除。
    }
  }
  if (requestId === favoriteRequestId) unavailableFiles.value = unavailable;
};
const favoriteSongs = ref<SongResult[]>([]);
const loading = ref(false);
const noMore = ref(false);

// 多选相关
const isSelecting = ref(false);
const selectedSongs = ref<number[]>([]);
const { batchDownloadMusic, isDownloading } = useDownload();

// 开始多选
const startSelect = () => {
  isSelecting.value = true;
  selectedSongs.value = [];
};

// 取消多选
const cancelSelect = () => {
  isSelecting.value = false;
  selectedSongs.value = [];
};

// 处理选择
const handleSelect = (songId: number, selected: boolean) => {
  if (selected) {
    selectedSongs.value.push(songId);
  } else {
    selectedSongs.value = selectedSongs.value.filter((id) => id !== songId);
  }
};

// 批量下载
const handleBatchDownload = async () => {
  // 获取选中歌曲的信息
  const selectedSongsList = selectedSongs.value
    .map((songId) => favoriteSongs.value.find((s) => s.id === songId))
    .filter((song) => song && !song.playMusicUrl?.startsWith('local://')) as SongResult[];

  // 使用hook中的批量下载功能
  await batchDownloadMusic(selectedSongsList);

  // 下载完成后取消选择
  cancelSelect();
};

// 排序相关
const isDescending = ref(true); // 默认倒序显示

// 切换排序方式
const toggleSort = (descending: boolean) => {
  if (isDescending.value === descending) return;
  isDescending.value = descending;
  currentPage.value = 1;
  favoriteSongs.value = [];
  noMore.value = false;
  getFavoriteSongs();
};

// 无限滚动相关
const pageSize = 100;
const currentPage = ref(1);

const props = defineProps({
  isComponent: {
    type: Boolean,
    default: false
  },
  showOrigin: {
    type: Boolean,
    default: false
  }
});

// 获取当前页的收藏歌曲ID
const getCurrentPageIds = () => {
  let ids = [...favoriteList.value]; // 复制一份以免修改原数组

  // 根据排序方式调整顺序
  if (isDescending.value) {
    ids = ids.reverse(); // 倒序，最新收藏的在前面
  }

  const startIndex = (currentPage.value - 1) * pageSize;
  const endIndex = startIndex + pageSize;
  // 返回原始ID，不进行类型转换
  return ids.slice(startIndex, endIndex);
};

// 获取收藏歌曲详情
let favoriteRequestId = 0;
const getFavoriteSongs = async () => {
  if (props.isComponent && currentPage.value > 1 && favoriteSongs.value.length >= 16) return;

  const requestId = ++favoriteRequestId;
  if (favoriteList.value.length === 0) {
    favoriteSongs.value = [];
    loading.value = false;
    return;
  }

  loading.value = true;
  try {
    const currentIds = getCurrentPageIds();
    void checkLocalFiles(currentIds.filter((id): id is SongResult => typeof id === 'object'), requestId);

    const musicIds = currentIds.filter(
      (id) => (typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && /^\d+$/.test(id))
    ).map((id) => Number(id));

    // 处理音乐数据
    let neteaseSongs: SongResult[] = [];
    if (musicIds.length > 0) {
      try {
        const res = await getMusicDetail(musicIds);
        if (res.data.songs) {
          neteaseSongs = res.data.songs.map((song: SongResult) => ({
            ...song,
            picUrl: song.al?.picUrl || '',
            source: 'netease'
          }));
        }
      } catch (error) {
        console.error('获取网易云收藏详情失败:', error);
      }
      if (requestId !== favoriteRequestId) return;
    }

    console.log('获取数据统计:', {
      neteaseSongs: neteaseSongs.length
    });

    // 合并数据（含网易云曲目、外部全网曲库与自托管曲库快照），保持原有顺序
    const newSongs = currentIds
      .map((id) => {
        if (typeof id === 'object') return id;
        const strId = String(id);
        const found = neteaseSongs.find((song) => String(song.id) === strId);
        if (found) return found;
        const candidate =
          favoriteStore.getFavoriteTrackSnapshot(strId) ||
          playHistoryStore.musicHistory.find((song) => String(song.id) === strId);
        if (!candidate) return undefined;
        const liveCover = resolveSelfHostedCoverUrl(candidate);
        if (liveCover && liveCover !== candidate.picUrl) {
          return {
            ...candidate,
            picUrl: liveCover,
            al: candidate.al ? { ...candidate.al, picUrl: liveCover } : candidate.al
          };
        }
        return candidate;
      })
      .filter((song): song is SongResult => !!song);

    console.log(`最终歌曲列表: ${newSongs.length}首`);

    // 追加新数据而不是替换
    if (currentPage.value === 1) {
      favoriteSongs.value = newSongs;
    } else {
      favoriteSongs.value = [...favoriteSongs.value, ...newSongs];
    }

    // 判断是否还有更多数据
    noMore.value = currentPage.value * pageSize >= favoriteList.value.length;
  } catch (error) {
    console.error('获取收藏歌曲失败:', error);
  } finally {
    if (requestId === favoriteRequestId) loading.value = false;
  }
};

// 处理滚动事件
const handleScroll = (e: any) => {
  const { scrollTop, scrollHeight, offsetHeight } = e.target;
  const threshold = 100; // 距离底部多少像素时加载更多

  if (!loading.value && !noMore.value && scrollHeight - (scrollTop + offsetHeight) < threshold) {
    currentPage.value++;
    getFavoriteSongs();
  }
};

const hasLoaded = ref(false);

onMounted(async () => {
  if (!hasLoaded.value) {
    await playerStore.initializeFavoriteList();
    await getFavoriteSongs();
    hasLoaded.value = true;
  }
});

// 监听收藏列表变化，变化时重置并重新加载
watch(
  [favoriteList, () => favoriteStore.favoriteSnapshotRevision],
  async () => {
    hasLoaded.value = false;
    currentPage.value = 1;
    noMore.value = false;
    await getFavoriteSongs();
    hasLoaded.value = true;
  },
  { deep: true }
);

const handlePlay = () => {
  playerStore.setPlayList(favoriteSongs.value.filter(
    (song) => !song.playMusicUrl || !unavailableFiles.value.has(song.playMusicUrl)
  ));
};

const getItemAnimationDelay = (index: number) => {
  return setAnimationDelay(index, 30);
};

const router = useRouter();
const handleMore = () => {
  router.push('/history');
};

// 全选相关
const isAllSelected = computed(() => {
  return (
    favoriteSongs.value.length > 0 && selectedSongs.value.length === favoriteSongs.value.length
  );
});

const isIndeterminate = computed(() => {
  return selectedSongs.value.length > 0 && selectedSongs.value.length < favoriteSongs.value.length;
});

// 处理全选/取消全选
const handleSelectAll = (checked: boolean) => {
  if (checked) {
    selectedSongs.value = favoriteSongs.value.map((song) => song.id as number);
  } else {
    selectedSongs.value = [];
  }
};
</script>

<style lang="scss" scoped>
/* Scoped styles kept minimal as we use Tailwind classes */
</style>
