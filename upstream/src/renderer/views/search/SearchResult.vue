<template>
  <div
    class="search-result-page h-full w-full bg-white dark:bg-black transition-colors duration-500"
  >
    <n-scrollbar class="h-full" @scroll="handleScroll">
      <div class="search-result-content pb-32">
        <!-- Header Section -->
        <section class="header-section page-padding-x pt-8 pb-6">
          <div class="flex flex-col gap-6">
            <div>
              <h1
                ref="titleElRef"
                class="text-3xl md:text-4xl font-bold tracking-tight text-neutral-900 dark:text-white mb-1"
              >
                {{ currentKeyword }}
              </h1>
              <p class="text-neutral-500 dark:text-neutral-400">
                {{ t('search.title.searchList') }}
              </p>
            </div>

            <!-- Search Type Tabs -->
            <div class="flex items-center gap-2 overflow-x-auto no-scrollbar pb-2">
              <button
                v-for="type in searchTypeOptions"
                :key="type.key"
                class="px-4 py-2 rounded-full text-sm font-medium transition-all duration-200 whitespace-nowrap"
                :class="
                  searchType === type.key
                    ? 'bg-primary text-white shadow-lg shadow-primary/25'
                    : 'bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800'
                "
                @click="handleTypeChange(type.key)"
              >
                {{ type.label }}
              </button>
            </div>
          </div>
        </section>

        <!-- Action Bar (Sticky) -->
        <section
          v-if="searchDetail?.songs?.length && isSongSearch"
          class="action-bar sticky top-0 z-20 page-padding-x py-3 bg-white/80 dark:bg-black/80 backdrop-blur-xl border-b border-neutral-100 dark:border-neutral-800/50"
        >
          <div class="flex items-center justify-between gap-4">
            <div class="flex items-center gap-3">
              <!-- Play All Button -->
              <button
                type="button"
                class="play-all-btn flex items-center gap-2 px-6 py-2.5 rounded-full bg-primary hover:bg-primary/90 text-white font-semibold text-sm transition-all duration-200 hover:scale-105 active:scale-95 shadow-lg shadow-primary/25 disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:active:scale-100"
                :disabled="filteredSearchSongs.length === 0"
                @click="handlePlayAll"
              >
                <i class="ri-play-circle-line text-lg" />
                <span>{{ t('search.button.playAll') }}</span>
              </button>

              <!-- Batch Actions -->
              <div
                v-if="isElectron"
                class="h-8 w-[1px] bg-neutral-200 dark:bg-neutral-800 mx-1 hidden md:block"
              ></div>

              <button
                v-if="!isSelecting && isElectron"
                class="action-btn-icon w-10 h-10 rounded-full flex items-center justify-center bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 transition-all"
                :disabled="filteredSearchSongs.length === 0"
                @click="startSelect"
              >
                <i class="ri-checkbox-multiple-line text-lg" />
              </button>

              <div
                v-if="isSelecting"
                class="flex items-center gap-2 animate-in fade-in slide-in-from-left-2"
              >
                <n-checkbox
                  :checked="isAllSelected"
                  :indeterminate="isIndeterminate"
                  @update:checked="handleSelectAll"
                >
                  {{ t('common.selectAll') }}
                </n-checkbox>
                <button
                  class="px-4 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-bold hover:bg-primary/20 transition-all"
                  :disabled="visibleSelectedIds.length === 0 || isDownloading"
                  @click="handleBatchDownload"
                >
                  <i class="ri-download-line mr-1" />
                  {{ t('favorite.download', { count: visibleSelectedIds.length }) }}
                </button>
                <button
                  class="text-xs text-neutral-400 hover:text-neutral-600"
                  @click="cancelSelect"
                >
                  {{ t('common.cancel') }}
                </button>
              </div>
            </div>

            <!-- Right Tools -->
            <div class="flex items-center gap-3">
              <!-- 仅看离线可播开关 -->
              <button
                type="button"
                class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold border transition-all active:scale-95 whitespace-nowrap"
                :class="
                  onlyOfflinePlayable
                    ? 'bg-emerald-500 text-white border-emerald-500 shadow-sm shadow-emerald-500/30'
                    : 'bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-300 border-neutral-200 dark:border-neutral-800'
                "
                @click="toggleOnlyOffline"
              >
                <i class="ri-download-cloud-2-line text-sm"></i>
                <span>仅看离线可播</span>
              </button>

              <!-- Layout Toggle -->
              <button
                v-if="!isMobile"
                class="action-btn-icon w-10 h-10 rounded-full flex items-center justify-center bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 transition-all"
                @click="toggleLayout"
              >
                <i :class="isCompactLayout ? 'ri-list-check-2' : 'ri-grid-line'" class="text-lg" />
              </button>
            </div>
          </div>
        </section>

        <!-- Results Section -->
        <section class="results-section page-padding-x mt-6">
          <button
            v-if="viewFlags.showExternalRetryBanner"
            type="button"
            class="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
            :disabled="searchDetailLoading || isLoadingMore"
            @click="loadSearch(false, true)"
          >
            部分来源暂时不可用，点击重试
          </button>
          <n-spin :show="searchDetailLoading && !isLoadingMore">
            <div
              v-if="searchDetailLoading && !isLoadingMore"
              class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6"
            >
              <div v-for="i in 12" :key="i" class="space-y-3">
                <div class="aspect-square skeleton-shimmer rounded-2xl" />
                <div class="h-4 w-3/4 skeleton-shimmer rounded-lg" />
              </div>
            </div>

            <template v-else>
              <div
                v-if="viewFlags.showCatalogSuggestion"
                class="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-amber-200/70 dark:border-amber-500/20 bg-amber-50/80 dark:bg-amber-500/10 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200"
              >
                <span>部分歌曲受网易云版权限制（如周杰伦）？切换到「全网曲库」搜索完整原曲</span>
                <button
                  type="button"
                  class="flex-shrink-0 rounded-full bg-amber-500 px-3 py-1 font-semibold text-white hover:bg-amber-600 transition-colors"
                  @click="handleTypeChange(SEARCH_TYPE.EXTERNAL)"
                >
                  切到全网曲库
                </button>
              </div>

              <!-- Initial Normal Search Error -->
              <div
                v-if="viewFlags.showInitialError"
                class="flex flex-col items-center justify-center py-20 text-center"
                role="alert"
              >
                <i class="ri-wifi-off-line text-5xl mb-3 text-amber-500 opacity-80" aria-hidden="true"></i>
                <p class="text-base font-semibold text-neutral-800 dark:text-neutral-100">
                  {{ t('search.error.searchFailed') }}
                </p>
                <p class="text-xs text-neutral-400 mt-1.5 mb-5">
                  {{ t('search.error.retryHint') }}
                </p>
                <button
                  type="button"
                  class="inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-primary hover:bg-primary/90 text-white text-sm font-semibold shadow-sm transition-all active:scale-95 disabled:opacity-50"
                  :disabled="searchDetailLoading || isLoadingMore"
                  @click="retryNormalSearch"
                >
                  <i class="ri-refresh-line" aria-hidden="true"></i>
                  <span>{{ t('common.retry') }}</span>
                </button>
              </div>

              <template v-else>
                <!-- Music List Style (Songs) -->
                <div v-if="isSongSearch" class="song-results-list">
                  <div
                    v-if="viewFlags.showOfflineFilterEmpty"
                    class="flex flex-col items-center justify-center py-16 text-neutral-400"
                  >
                    <i class="ri-wifi-off-line text-4xl mb-3 opacity-30"></i>
                    <p class="text-sm">当前搜索结果暂无离线可播歌曲</p>
                  </div>
                  <div
                    v-for="(item, index) in filteredSearchSongs"
                    :key="item.id"
                    class="mb-2 animate-item"
                    :style="{ animationDelay: calculateAnimationDelay(index % 30, 0.04) }"
                  >
                    <song-item
                      :index="index"
                      :item="formatSong(item)"
                      :compact="isCompactLayout"
                      :selectable="isSelecting"
                      :selected="selectedSongs.includes(item.id)"
                      :is-next="true"
                      @play="handlePlay"
                      @select="(id, selected) => handleSelect(id, selected)"
                    />
                  </div>
                </div>

                <!-- Grid Style (Albums, Playlists, MVs, Radios) -->
                <div v-else>
                  <!-- MV Grid (Needs fewer columns) -->
                  <div
                    v-if="searchType === SEARCH_TYPE.MV"
                    class="grid grid-cols-1 gap-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4"
                  >
                    <div
                      v-for="(item, index) in searchDetail?.mvs"
                      :key="item.id"
                      class="animate-item"
                      :style="{ animationDelay: calculateAnimationDelay(index % 30, 0.04) }"
                    >
                      <search-item :item="item" />
                    </div>
                  </div>

                  <!-- Others (Albums, Playlists, Radios) -->
                  <div
                    v-else
                    class="grid grid-cols-2 gap-6 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
                  >
                    <template v-for="(list, key) in searchDetail" :key="key">
                      <template
                        v-if="
                          key.toString() !== 'songs' &&
                          key.toString() !== 'djRadios' &&
                          key.toString() !== 'mvs'
                        "
                      >
                        <div
                          v-for="(item, index) in list"
                          :key="item.id"
                          class="animate-item"
                          :style="{ animationDelay: calculateAnimationDelay(index % 30, 0.04) }"
                        >
                          <search-item :item="item" />
                        </div>
                      </template>

                      <!-- Handle djRadios specifically if they are in searchDetail -->
                      <template v-if="key.toString() === 'djRadios'">
                        <div
                          v-for="(item, index) in searchDetail?.djRadios || []"
                          :key="item.id"
                          class="animate-item"
                          :style="{ animationDelay: calculateAnimationDelay(index % 30, 0.04) }"
                        >
                          <search-item :item="item" />
                        </div>
                      </template>
                    </template>
                  </div>
                </div>

                <!-- Genuine Empty State -->
                <div
                  v-if="viewFlags.showEmptyState"
                  class="flex flex-col items-center justify-center py-20 text-neutral-400"
                >
                  <i class="ri-search-line text-6xl mb-4 opacity-20"></i>
                  <p>{{ t('comp.musicList.noSearchResults') }}</p>
                </div>

                <!-- Loading More / Footer -->
                <div
                  v-if="isLoadingMore || viewFlags.showLoadMoreError || viewFlags.showNoMore"
                  class="mt-12 py-8 border-t border-neutral-100 dark:border-neutral-800"
                >
                  <div v-if="isLoadingMore" class="flex flex-col items-center gap-4">
                    <n-spin size="small" />
                    <span class="text-xs text-neutral-400 font-medium tracking-widest uppercase">
                      {{ t('search.loading.more') }}
                    </span>
                  </div>
                  <div
                    v-else-if="viewFlags.showLoadMoreError"
                    class="flex items-center justify-center gap-3"
                    role="alert"
                  >
                    <span class="text-xs text-neutral-500 dark:text-neutral-400">
                      {{ t('search.error.loadMoreFailed') }}
                    </span>
                    <button
                      type="button"
                      class="inline-flex items-center gap-1 px-4 py-1.5 rounded-full bg-primary hover:bg-primary/90 text-white text-xs font-semibold transition-all active:scale-95 disabled:opacity-50"
                      :disabled="isLoadingMore"
                      @click="retryNormalSearch"
                    >
                      <i class="ri-refresh-line" aria-hidden="true"></i>
                      <span>{{ t('common.retry') }}</span>
                    </button>
                  </div>
                  <div v-else-if="viewFlags.showNoMore" class="text-center">
                    <span
                      class="text-xs text-neutral-400 font-medium tracking-widest uppercase opacity-50"
                    >
                      — {{ t('search.noMore') }} —
                    </span>
                  </div>
                </div>
              </template>
            </template>
          </n-spin>
        </section>
      </div>
    </n-scrollbar>
    <play-bottom />
  </div>
</template>

<script lang="ts" setup>
import { useDateFormat } from '@vueuse/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';

import { getSearch, searchExternalMusic } from '@/api/search';
import PlayBottom from '@/components/common/PlayBottom.vue';
import SearchItem from '@/components/common/SearchItem.vue';
import SongItem from '@/components/common/SongItem.vue';
import { SEARCH_TYPE, SEARCH_TYPES } from '@/const/bar-const';
import { useDownload } from '@/hooks/useDownload';
import { useScrollTitle } from '@/hooks/useScrollTitle';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import { usePlayerStore } from '@/store/modules/player';
import { useSearchStore } from '@/store/modules/search';
import type { SongResult } from '@/types/music';
import { calculateAnimationDelay, isElectron, isMobile } from '@/utils';
import { triggerHaptic } from '@/utils/androidBridge';
import {
  catalogUnavailable,
  createSearchBatchGuard,
  mergeCatalogSongs,
  type CatalogPages
} from '@/utils/catalogSearchState';
import { toExternalSongResult } from '@/utils/externalTrack';
import {
  assertValidNormalSearchResponse,
  countSearchBuckets,
  createEmptySearchBuckets,
  createNormalSearchController,
  mergeSearchBuckets,
  resolveSearchPlayAll,
  resolveSearchSinglePlay,
  resolveSearchViewFlags,
  type NormalSearchBuckets,
  type NormalSearchErrorMode
} from '@/utils/searchResultHelpers';

defineOptions({
  name: 'SearchResult'
});

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const playerStore = usePlayerStore();
const platformAccountsStore = usePlatformAccountsStore();
const searchStore = useSearchStore();
const offlineStore = useOfflineAvailabilityStore();
offlineStore.ensureInitialized();

const onlyOfflinePlayable = ref(false);
const toggleOnlyOffline = () => {
  triggerHaptic('selection');
  onlyOfflinePlayable.value = !onlyOfflinePlayable.value;
  if (onlyOfflinePlayable.value) {
    void offlineStore.refresh();
  }
};

const formatSong = (item: any) => {
  if (!item) return null;
  return {
    ...item,
    picUrl: item.al?.picUrl || item.picUrl,
    song: {
      artists: item.ar || item.artists,
      name: item.name,
      id: item.id
    }
  };
};

const searchDetail = ref<NormalSearchBuckets | undefined>();
const searchType = computed(() => searchStore.searchType as number);
const isSongSearch = computed(
  () => searchType.value === SEARCH_TYPE.MUSIC || searchType.value === SEARCH_TYPE.EXTERNAL
);
const searchDetailLoading = ref(false);

const filteredSearchSongs = computed(() => {
  const songs = searchDetail.value?.songs || [];
  if (!onlyOfflinePlayable.value) return songs;
  return songs.filter((item: any) => offlineStore.isOfflinePlayable(item));
});

const ITEMS_PER_PAGE = 30;
const page = ref(0);
const hasMore = ref(true);
const isLoadingMore = ref(false);
const hasCompletedRequest = ref(false);
const currentKeyword = computed(() => (route.query.keyword as string) || '');

const titleElRef = ref<HTMLElement | null>(null);
useScrollTitle(currentKeyword, titleElRef);

const searchTypeOptions = computed(() => {
  return SEARCH_TYPES.map((type) => ({
    label: t(type.label),
    key: type.key
  }));
});

const rawResultCount = computed(() => countSearchBuckets(searchDetail.value));
const visibleResultCount = computed(() =>
  isSongSearch.value ? filteredSearchSongs.value.length : rawResultCount.value
);

const isSelecting = ref(false);
const selectedSongs = ref<Array<number | string>>([]);
const { isDownloading, batchDownloadMusic } = useDownload();
const isCompactLayout = ref(
  isMobile.value ? false : localStorage.getItem('musicListLayout') === 'compact'
);

const visibleSelectedIds = computed(() => {
  const visibleSet = new Set(filteredSearchSongs.value.map((s: any) => s.id));
  return selectedSongs.value.filter((id) => visibleSet.has(id));
});

const startSelect = () => {
  if (filteredSearchSongs.value.length === 0) return;
  isSelecting.value = true;
  selectedSongs.value = [];
};

const cancelSelect = () => {
  isSelecting.value = false;
  selectedSongs.value = [];
};

const handleSelect = (id: number | string, selected: boolean) => {
  if (selected) {
    if (!selectedSongs.value.includes(id)) {
      selectedSongs.value.push(id);
    }
  } else {
    selectedSongs.value = selectedSongs.value.filter((i) => i !== id);
  }
};

const isAllSelected = computed(
  () =>
    filteredSearchSongs.value.length > 0 &&
    visibleSelectedIds.value.length === filteredSearchSongs.value.length
);

const isIndeterminate = computed(
  () =>
    visibleSelectedIds.value.length > 0 &&
    visibleSelectedIds.value.length < filteredSearchSongs.value.length
);

const handleSelectAll = (checked: boolean) => {
  selectedSongs.value = checked ? filteredSearchSongs.value.map((s: any) => s.id) : [];
};

const handleBatchDownload = async () => {
  const list = visibleSelectedIds.value
    .map((id) => filteredSearchSongs.value.find((s: any) => s.id === id))
    .filter((s) => s)
    .map(formatSong) as SongResult[];
  if (list.length === 0) return;
  await batchDownloadMusic(list);
  cancelSelect();
};

const toggleLayout = () => {
  isCompactLayout.value = !isCompactLayout.value;
  localStorage.setItem('musicListLayout', isCompactLayout.value ? 'compact' : 'normal');
};

const catalogFailed = ref(false);
const normalErrorMode = ref<NormalSearchErrorMode>('none');

const viewFlags = computed(() =>
  resolveSearchViewFlags({
    isExternal: searchType.value === SEARCH_TYPE.EXTERNAL,
    isSongSearch: isSongSearch.value,
    loading: searchDetailLoading.value,
    isLoadingMore: isLoadingMore.value,
    rawCount: rawResultCount.value,
    visibleCount: visibleResultCount.value,
    hasMore: hasMore.value,
    catalogFailed: catalogFailed.value,
    normalErrorMode: normalErrorMode.value,
    onlyOfflinePlayable: onlyOfflinePlayable.value,
    hasCompletedRequest: hasCompletedRequest.value
  })
);

const searchBatch = createSearchBatchGuard(() => [
  route.name,
  route.query.keyword,
  route.query.type,
  searchType.value
]);
let previousCatalogSongs: SongResult[] = [];
let providerPages: CatalogPages | null = null;
let lastCatalogRequest: { page: number; cursors: CatalogPages | null } = { page: 1, cursors: null };

const normalSearch = createNormalSearchController<NormalSearchBuckets>({
  pageSize: ITEMS_PER_PAGE,
  readContext: () => [route.name, route.query.keyword, route.query.type, searchType.value],
  emptyState: createEmptySearchBuckets,
  mergeState: mergeSearchBuckets,
  onChange: (snap) => {
    if (searchType.value === SEARCH_TYPE.EXTERNAL) return;
    searchDetail.value =
      snap.hasCompletedRequest || countSearchBuckets(snap.data) > 0 ? snap.data : undefined;
    searchDetailLoading.value = snap.loading;
    isLoadingMore.value = snap.isLoadingMore;
    hasMore.value = snap.hasMore;
    hasCompletedRequest.value = snap.hasCompletedRequest;
    normalErrorMode.value = snap.errorMode;
  }
});

const dateFormat = (time: any) => useDateFormat(time, 'YYYY.MM.DD').value;

const loadSearch = async (isLoadMore = false, retry = false) => {
  const keywords = currentKeyword.value;
  if (!keywords) return;

  const type = searchType.value;

  // 普通搜索（单曲、专辑、歌单、MV、电台）
  if (type !== SEARCH_TYPE.EXTERNAL) {
    searchBatch.invalidate();
    catalogFailed.value = false;
    const mode = retry ? 'retry' : isLoadMore ? 'load-more' : 'fresh';
    const outcome = await normalSearch.run(mode, async ({ offset, limit }) => {
      const { data } = await getSearch({
        keywords,
        type,
        limit,
        offset
      });
      const result = assertValidNormalSearchResponse(data);

      const songs = (result.songs || []).map((item: any) => ({
        ...item,
        picUrl: item.al?.picUrl || item.picUrl,
        artists: item.ar || item.artists
      }));

      const albums = (result.albums || []).map((item: any) => ({
        ...item,
        type: '专辑',
        desc: `${item.artist?.name || ''} ${item.company || ''} ${item.publishTime ? dateFormat(item.publishTime) : ''}`.trim()
      }));

      const mvs = (result.mvs || []).map((item: any) => ({
        ...item,
        picUrl: item.cover || item.picUrl,
        playCount: item.playCount,
        desc: (item.artists || []).map((artist: any) => artist.name).filter(Boolean).join('/'),
        type: 'mv'
      }));

      const playlists = (result.playlists || []).map((item: any) => ({
        ...item,
        picUrl: item.coverImgUrl || item.picUrl,
        playCount: item.playCount,
        desc: item.creator?.nickname || '',
        type: 'playlist'
      }));

      const djRadios = (result.djRadios || []).map((item: any) => ({
        ...item,
        picUrl: item.picUrl,
        desc: item.dj?.nickname || '',
        type: 'djRadio'
      }));

      return {
        data: { songs, albums, mvs, playlists, djRadios },
        hasMore:
          songs.length === limit ||
          albums.length === limit ||
          mvs.length === limit ||
          playlists.length === limit ||
          djRadios.length === limit
      };
    });
    if (!outcome.ok && !outcome.skipped && !outcome.stale) {
      console.error(t('search.error.searchFailed'), outcome.error);
    }
    return;
  }

  // 全网曲库搜索（保留现有部分失败重试和游标分页逻辑）
  normalSearch.invalidate();
  normalErrorMode.value = 'none';

  if (isLoadMore && !retry && searchDetailLoading.value) return;
  if (retry && (searchDetailLoading.value || isLoadingMore.value)) return;
  if (!isLoadMore && !retry) {
    catalogFailed.value = false;
    providerPages = null;
    isLoadingMore.value = false;
    hasCompletedRequest.value = false;
    searchDetail.value = undefined;
    page.value = 0;
    hasMore.value = true;
    searchDetailLoading.value = true;
  } else {
    if (!retry && (isLoadingMore.value || !hasMore.value)) return;
    isLoadingMore.value = true;
  }

  const current = searchBatch.start();
  try {
    const requested = retry ? lastCatalogRequest : { page: page.value + 1, cursors: providerPages };
    if (!retry) previousCatalogSongs = searchDetail.value?.songs || [];
    lastCatalogRequest = requested;
    const { data } = await searchExternalMusic({
      keywords,
      page: requested.page,
      providerPages: requested.cursors,
      limit: ITEMS_PER_PAGE,
      qqCookie: platformAccountsStore.isQqBound ? platformAccountsStore.getQqCookie() : undefined
    });
    if (!current()) return;
    if (data?.code !== 200) throw new Error('Catalog search unavailable');
    catalogFailed.value = catalogUnavailable(data.result?.providers);
    providerPages = data.result?.nextPages ?? null;
    const rawSongs: any[] = Array.isArray(data?.result?.songs) ? data.result.songs : [];
    const existing = isLoadMore || retry ? searchDetail.value : undefined;
    const songs = mergeCatalogSongs(
      previousCatalogSongs,
      rawSongs.map((song) => toExternalSongResult(song))
    );
    searchDetail.value = existing
      ? { ...existing, songs }
      : { songs, albums: [], mvs: [], playlists: [], djRadios: [] };

    hasMore.value = Boolean(data?.result?.hasMore);
    hasCompletedRequest.value = true;
    page.value = requested.page;
  } catch (error) {
    if (!current()) return;
    catalogFailed.value = true;
    console.error(t('search.error.searchFailed'), error);
  } finally {
    if (current()) {
      searchDetailLoading.value = false;
      isLoadingMore.value = false;
    }
  }
};

const retryNormalSearch = () => {
  void loadSearch(false, true);
};

const handleTypeChange = (type: number) => {
  searchStore.searchType = type;
  router.replace({
    path: '/search-result',
    query: {
      ...route.query,
      type
    }
  });
};

const handleScroll = (e: any) => {
  const { scrollTop, scrollHeight, clientHeight } = e.target;
  if (scrollTop + clientHeight >= scrollHeight - 100 && !isLoadingMore.value && hasMore.value) {
    void loadSearch(true);
  }
};

const handlePlay = (item: any) => {
  const plan = resolveSearchSinglePlay({
    isSongSearch: isSongSearch.value,
    visibleSongs: filteredSearchSongs.value,
    clickedItem: item,
    formatSong
  });
  if (plan.action === 'set-queue') {
    playerStore.setPlayList(plan.queue);
  } else if (plan.action === 'add-next') {
    playerStore.addToNextPlay(plan.target);
  }
};

const handlePlayAll = () => {
  const plan = resolveSearchPlayAll({
    isSongSearch: isSongSearch.value,
    visibleSongs: filteredSearchSongs.value,
    formatSong
  });
  if (!plan) return;
  playerStore.setPlayList(plan.queue);
  playerStore.setPlay(plan.first);
};

onMounted(() => {
  if (route.query.type) {
    searchStore.searchType = Number(route.query.type);
  }
  if (currentKeyword.value) {
    void loadSearch();
  }
});

watch(
  () => [route.name, route.query.keyword, route.query.type],
  () => {
    if (route.name !== 'searchResult' || !currentKeyword.value) {
      searchBatch.invalidate();
      normalSearch.reset({ hasMore: false });
      searchDetailLoading.value = isLoadingMore.value = catalogFailed.value = false;
      normalErrorMode.value = 'none';
      hasCompletedRequest.value = false;
      searchDetail.value = undefined;
      hasMore.value = false;
      return;
    }
    if (route.query.type) searchStore.searchType = Number(route.query.type);
    void loadSearch();
  }
);
</script>

<style lang="scss" scoped>
.search-result-page {
  position: relative;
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

.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
  &::-webkit-scrollbar {
    display: none;
  }
}
</style>
