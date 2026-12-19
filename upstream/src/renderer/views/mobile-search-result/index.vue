<template>
  <div class="mobile-search-result">
    <!-- 搜索结果头部 -->
    <div class="result-header" :class="{ 'safe-area-top': hasSafeArea }">
      <div class="header-back" @click="goBack">
        <i class="ri-arrow-left-s-line"></i>
      </div>
      <div class="header-keyword">{{ keyword }}</div>
      <div class="header-actions">
        <div class="action-btn" @click="openSearch">
          <i class="ri-search-line"></i>
        </div>
      </div>
    </div>

    <!-- 搜索类型标签 -->
    <div class="search-types">
      <div
        v-for="type in searchTypes"
        :key="type.key"
        class="type-tag"
        :class="{ active: searchType === type.key }"
        @click="selectType(type.key)"
      >
        {{ type.label }}
      </div>
      <div
        v-if="isSongSearch"
        class="type-tag offline-filter-tag"
        :class="{ 'offline-active': onlyOfflinePlayable }"
        @click="toggleOnlyOffline"
      >
        <i class="ri-download-cloud-2-line mr-1"></i>仅看离线可播
      </div>
    </div>

    <!-- 搜索结果列表 -->
    <div class="result-content" @scroll="handleScroll">
      <div
        v-if="viewFlags.showCatalogSuggestion"
        class="mx-0 mb-3 flex items-center justify-between gap-2 rounded-2xl border border-amber-200/70 dark:border-amber-500/20 bg-amber-50/85 dark:bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200"
        @click="selectType(SEARCH_TYPE.EXTERNAL)"
      >
        <span class="truncate">搜不到原曲（如周杰伦）？点此切到「全网曲库」</span>
        <span class="flex-shrink-0 rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-white">
          全网曲库
        </span>
      </div>

      <button
        v-if="viewFlags.showExternalRetryBanner"
        type="button"
        class="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        :disabled="loading || isLoadingMore"
        @click="performSearch(false, true)"
      >
        部分来源暂时不可用，点击重试
      </button>

      <!-- 加载中 -->
      <div v-if="loading && !results.length" class="loading-state">
        <n-spin size="medium" />
        <span class="ml-2">{{ t('search.loading.searching') }}</span>
      </div>

      <!-- 首次搜索失败 -->
      <div v-else-if="viewFlags.showInitialError" class="error-state" role="alert">
        <i class="ri-wifi-off-line error-icon" aria-hidden="true"></i>
        <p class="error-title">{{ t('search.error.searchFailed') }}</p>
        <p class="error-hint">{{ t('search.error.retryHint') }}</p>
        <button
          type="button"
          class="retry-primary-btn"
          :disabled="loading || isLoadingMore"
          @click="retryNormalSearch"
        >
          <i class="ri-refresh-line" aria-hidden="true"></i>
          <span>{{ t('common.retry') }}</span>
        </button>
      </div>

      <!-- 搜索结果 -->
      <div v-else-if="displayedResults.length" class="result-list">
        <!-- 歌曲搜索 -->
        <template v-if="isSongSearch">
          <div class="mobile-song-toolbar">
            <button
              type="button"
              class="mobile-play-all-btn"
              :disabled="displayedResults.length === 0"
              @click="handlePlayAll"
            >
              <i class="ri-play-circle-fill text-base" aria-hidden="true"></i>
              <span>{{ t('common.playAll') }}</span>
              <span class="text-[11px] opacity-80 tabular-nums">({{ displayedResults.length }})</span>
            </button>
          </div>
          <song-item
            v-for="item in displayedResults"
            :key="item.id"
            :item="item"
            :is-next="true"
            @play="handlePlay"
          />
        </template>

        <!-- 专辑/歌单/MV/电台 搜索 -->
        <template v-else>
          <search-item v-for="item in displayedResults" :key="item.id" :item="item" class="mb-3" />
        </template>

        <!-- 加载更多 -->
        <div v-if="isLoadingMore" class="loading-more">
          <n-spin size="small" />
          <span class="ml-2">{{ t('search.loading.more') }}</span>
        </div>

        <!-- 翻页加载失败（保留已加载结果，同页重试） -->
        <div v-else-if="viewFlags.showLoadMoreError" class="load-more-error" role="alert">
          <span class="load-more-error-text">{{ t('search.error.loadMoreFailed') }}</span>
          <button
            type="button"
            class="retry-inline-btn"
            :disabled="isLoadingMore"
            @click="retryNormalSearch"
          >
            <i class="ri-refresh-line" aria-hidden="true"></i>
            <span>{{ t('common.retry') }}</span>
          </button>
        </div>

        <!-- 没有更多 -->
        <div v-else-if="viewFlags.showNoMore" class="no-more">
          {{ t('search.noMore') }}
        </div>
      </div>

      <!-- 仅看离线可播筛选后无结果 -->
      <div v-else-if="viewFlags.showOfflineFilterEmpty" class="empty-state">
        <i class="ri-wifi-off-line"></i>
        <span>当前搜索结果暂无离线可播歌曲</span>
      </div>

      <!-- 真空结果 -->
      <div v-else-if="viewFlags.showEmptyState" class="empty-state">
        <i class="ri-search-line"></i>
        <span>{{ t('comp.musicList.noSearchResults') }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';

import { getSearch, searchExternalMusic } from '@/api/search';
import SearchItem from '@/components/common/SearchItem.vue';
import SongItem from '@/components/common/SongItem.vue';
import { SEARCH_TYPE, SEARCH_TYPES } from '@/const/bar-const';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import { usePlayerStore } from '@/store/modules/player';
import { useSearchStore } from '@/store/modules/search';
import { triggerHaptic } from '@/utils/androidBridge';
import {
  catalogUnavailable,
  createSearchBatchGuard,
  mergeCatalogSongs,
  type CatalogPages
} from '@/utils/catalogSearchState';
import { toExternalSongResult } from '@/utils/externalTrack';
import {
  appendUniqueByKey,
  assertValidNormalSearchResponse,
  createNormalSearchController,
  resolveSearchPlayAll,
  resolveSearchSinglePlay,
  resolveSearchViewFlags,
  type NormalSearchErrorMode
} from '@/utils/searchResultHelpers';

const { t, locale } = useI18n();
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

// 注入是否有安全区域
const hasSafeArea = inject('hasSafeArea', false);

// 搜索关键词
const keyword = ref((route.query.keyword as string) || '');

// 搜索类型
const searchType = ref(Number(route.query.type) || searchStore.searchType || 1);
const isSongSearch = computed(
  () => searchType.value === SEARCH_TYPE.MUSIC || searchType.value === SEARCH_TYPE.EXTERNAL
);
const searchTypes = computed(() => {
  locale.value;
  return SEARCH_TYPES.map((type) => ({
    label: t(type.label),
    key: type.key
  }));
});

// 搜索结果
const results = ref<any[]>([]);
const loading = ref(false);

const displayedResults = computed(() => {
  if (!isSongSearch.value || !onlyOfflinePlayable.value) {
    return results.value;
  }
  return results.value.filter((item) => offlineStore.isOfflinePlayable(item));
});

// 分页与错误状态
const ITEMS_PER_PAGE = 30;
const page = ref(1);
const hasMore = ref(true);
const isLoadingMore = ref(false);
const hasCompletedRequest = ref(false);
const catalogFailed = ref(false);
const normalErrorMode = ref<NormalSearchErrorMode>('none');

const viewFlags = computed(() =>
  resolveSearchViewFlags({
    isExternal: searchType.value === SEARCH_TYPE.EXTERNAL,
    isSongSearch: isSongSearch.value,
    loading: loading.value,
    isLoadingMore: isLoadingMore.value,
    rawCount: results.value.length,
    visibleCount: displayedResults.value.length,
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
let previousCatalogSongs: typeof results.value = [];
let providerPages: CatalogPages | null = null;
let lastCatalogRequest: { page: number; cursors: CatalogPages | null } = { page: 1, cursors: null };

const getMobileResultKey = (item: any) =>
  item?.id !== undefined && item?.id !== null ? `${item.type || searchType.value}:${item.id}` : '';

const normalSearch = createNormalSearchController<any[]>({
  pageSize: ITEMS_PER_PAGE,
  readContext: () => [route.name, route.query.keyword, route.query.type, searchType.value],
  emptyState: () => [],
  mergeState: (previous, incoming, isLoadMore) =>
    isLoadMore
      ? appendUniqueByKey(previous, incoming, getMobileResultKey)
      : appendUniqueByKey([], incoming, getMobileResultKey),
  onChange: (snap) => {
    if (searchType.value === SEARCH_TYPE.EXTERNAL) return;
    results.value = snap.data;
    loading.value = snap.loading;
    isLoadingMore.value = snap.isLoadingMore;
    hasMore.value = snap.hasMore;
    hasCompletedRequest.value = snap.hasCompletedRequest;
    normalErrorMode.value = snap.errorMode;
  }
});

const mapNormalMobileResults = (type: number, result: Record<string, any>) => {
  if (type === SEARCH_TYPE.MUSIC) {
    return (result.songs || []).map((item: any) => ({
      ...item,
      picUrl: item.al?.picUrl || item.picUrl,
      artists: item.ar || item.artists,
      source: 'netease'
    }));
  }
  if (type === SEARCH_TYPE.ALBUM) {
    return (result.albums || []).map((item: any) => ({
      ...item,
      desc: `${item.artist?.name || ''} ${item.company || ''}`.trim(),
      type: 'album'
    }));
  }
  if (type === SEARCH_TYPE.PLAYLIST) {
    return (result.playlists || []).map((item: any) => ({
      ...item,
      picUrl: item.coverImgUrl || item.picUrl,
      playCount: item.playCount,
      desc: item.creator?.nickname || '',
      type: 'playlist'
    }));
  }
  if (type === SEARCH_TYPE.MV) {
    return (result.mvs || []).map((item: any) => ({
      ...item,
      picUrl: item.cover || item.picUrl,
      playCount: item.playCount,
      desc: (item.artists || []).map((artist: any) => artist.name).filter(Boolean).join('/'),
      type: 'mv'
    }));
  }
  if (type === SEARCH_TYPE.DJ_RADIO) {
    return (result.djRadios || []).map((item: any) => ({
      ...item,
      picUrl: item.picUrl,
      desc: item.dj?.nickname || '',
      type: 'djRadio'
    }));
  }
  return [];
};

// 执行搜索
const performSearch = async (isLoadMore = false, retry = false) => {
  const keywords = keyword.value;
  const type = searchType.value;
  if (!keywords) return;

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
      const mapped = mapNormalMobileResults(type, result);
      return {
        data: mapped,
        hasMore: mapped.length === limit
      };
    });
    if (!outcome.ok && !outcome.skipped && !outcome.stale) {
      console.error('搜索失败:', outcome.error);
    }
    return;
  }

  // 全网曲库搜索（保留部分失败重试与游标逻辑）
  normalSearch.invalidate();
  normalErrorMode.value = 'none';

  if (isLoadMore && !retry && loading.value) return;
  if (retry && (loading.value || isLoadingMore.value)) return;
  if (!isLoadMore && !retry) {
    catalogFailed.value = false;
    providerPages = null;
    isLoadingMore.value = false;
    hasCompletedRequest.value = false;
  }

  if (isLoadMore || retry) {
    if (!retry && (!hasMore.value || isLoadingMore.value)) return;
    isLoadingMore.value = true;
  } else {
    loading.value = true;
    results.value = [];
    page.value = 1;
    hasMore.value = true;
  }

  const current = searchBatch.start();
  try {
    const requested = retry ? lastCatalogRequest : { page: page.value, cursors: providerPages };
    if (!retry) previousCatalogSongs = results.value;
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
    results.value = mergeCatalogSongs(
      previousCatalogSongs,
      rawSongs.map((song) => toExternalSongResult(song))
    );

    hasMore.value = Boolean(data?.result?.hasMore);
    hasCompletedRequest.value = true;
    page.value = requested.page + 1;
  } catch (error) {
    if (!current()) return;
    catalogFailed.value = true;
    console.error('搜索失败:', error);
  } finally {
    if (current()) {
      loading.value = false;
      isLoadingMore.value = false;
    }
  }
};

const retryNormalSearch = () => {
  void performSearch(false, true);
};

// 选择搜索类型
const selectType = (type: number) => {
  if (searchType.value === type) return;

  searchType.value = type;
  searchStore.searchType = type;

  // 更新路由查询参数
  router.replace({
    query: {
      ...route.query,
      type: type.toString()
    }
  });
};

// 滚动加载更多
const handleScroll = (e: Event) => {
  const target = e.target as HTMLElement;
  const { scrollTop, scrollHeight, clientHeight } = target;

  if (scrollTop + clientHeight >= scrollHeight - 100) {
    void performSearch(true);
  }
};

// 播放音乐：仅使用当前筛选后的歌曲列表作为播放队列
const handlePlay = (item: any) => {
  const plan = resolveSearchSinglePlay({
    isSongSearch: isSongSearch.value,
    visibleSongs: displayedResults.value,
    clickedItem: item
  });
  if (plan.action === 'set-queue') {
    playerStore.setPlayList(plan.queue);
  } else if (plan.action === 'add-next') {
    playerStore.addToNextPlay(plan.target);
  }
};

// 播放全部：仅播放当前筛选后的可见歌曲
const handlePlayAll = () => {
  const plan = resolveSearchPlayAll({
    isSongSearch: isSongSearch.value,
    visibleSongs: displayedResults.value
  });
  if (!plan) return;
  playerStore.setPlayList(plan.queue);
  playerStore.setPlay(plan.first);
};

// 返回
const goBack = () => {
  router.back();
};

// 打开搜索
const openSearch = () => {
  router.push('/mobile-search');
};

// 监听路由变化
watch(
  () => route.query,
  (query) => {
    if (route.path !== '/mobile-search-result') {
      searchBatch.invalidate();
      normalSearch.invalidate();
      loading.value = isLoadingMore.value = false;
      return;
    }
    keyword.value = typeof query.keyword === 'string' ? query.keyword : '';
    searchType.value = Number(query.type) || searchStore.searchType || 1;
    if (keyword.value) {
      void performSearch();
    } else {
      searchBatch.invalidate();
      normalSearch.reset({ hasMore: false });
      loading.value = isLoadingMore.value = catalogFailed.value = false;
      normalErrorMode.value = 'none';
      hasCompletedRequest.value = false;
      results.value = [];
      hasMore.value = false;
    }
  }
);

onMounted(() => {
  if (keyword.value) {
    void performSearch();
  }
});
</script>

<style lang="scss" scoped>
.mobile-search-result {
  @apply fixed inset-0 flex flex-col;
  background-color: var(--bg-color);
  background-image:
    radial-gradient(circle at 12% 0%, var(--naiwa-sky-glow) 0%, transparent 48%),
    radial-gradient(circle at 92% 6%, var(--naiwa-sun-glow) 0%, transparent 44%);
}

.result-header {
  @apply flex items-center gap-3 px-4 py-3;
  background: rgba(246, 250, 253, 0.8);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border-bottom: 1px solid rgba(186, 218, 238, 0.32);

  &.safe-area-top {
    padding-top: calc(var(--safe-area-inset-top, 0px) + 12px);
  }
}

.header-back,
.action-btn {
  @apply flex items-center justify-center w-9 h-9 rounded-full text-xl text-slate-700 active:scale-90 transition-transform;
  background: rgba(255, 255, 255, 0.85);
  border: 1px solid rgba(186, 218, 238, 0.45);
}

.header-keyword {
  @apply flex-1 text-[16px] font-bold text-slate-800 truncate;
}

.header-actions {
  @apply flex items-center gap-2;
}

.search-types {
  @apply flex gap-2 px-4 py-3 overflow-x-auto;
  border-bottom: 1px solid rgba(186, 218, 238, 0.28);

  &::-webkit-scrollbar {
    display: none;
  }
}

.type-tag {
  @apply px-4 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all duration-200 active:scale-95;
  background: rgba(255, 255, 255, 0.78);
  color: #475569;
  border: 1px solid rgba(186, 218, 238, 0.45);

  &.active {
    background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%);
    color: #ffffff;
    border-color: transparent;
    box-shadow: 0 4px 12px rgba(232, 146, 0, 0.26);
  }

  &.offline-active {
    background: linear-gradient(135deg, #10b981 0%, #059669 100%) !important;
    color: #ffffff !important;
    border-color: transparent !important;
    box-shadow: 0 4px 12px rgba(16, 185, 129, 0.28);
  }
}

.result-content {
  @apply flex-1 overflow-y-auto px-3 pt-2;
}

.mobile-song-toolbar {
  @apply flex items-center justify-between px-1 pb-2;
}

.mobile-play-all-btn {
  @apply inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all active:scale-95;
  background: rgba(255, 255, 255, 0.88);
  color: #1e293b;
  border: 1px solid rgba(186, 218, 238, 0.55);

  i {
    color: #eb8f00;
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.loading-state {
  @apply flex flex-col items-center justify-center py-20 text-slate-500;
}

.result-list {
  @apply pb-36 space-y-1;
}

.loading-more {
  @apply flex justify-center items-center py-4 text-slate-500;
}

.load-more-error {
  @apply flex items-center justify-center gap-3 py-4 px-3 rounded-2xl mt-2;
  background: rgba(255, 255, 255, 0.8);
  border: 1px solid rgba(245, 158, 11, 0.28);
}

.load-more-error-text {
  @apply text-xs font-medium text-slate-600;
}

.retry-inline-btn {
  @apply inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-bold text-white transition-transform active:scale-95;
  background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%);

  &:disabled {
    opacity: 0.5;
  }
}

.error-state {
  @apply flex flex-col items-center justify-center py-16 px-4 text-center;
}

.error-icon {
  @apply text-5xl mb-3 text-amber-500 opacity-80;
}

.error-title {
  @apply text-sm font-bold text-slate-700;
}

.error-hint {
  @apply text-xs text-slate-400 mt-1 mb-4;
}

.retry-primary-btn {
  @apply inline-flex items-center gap-1.5 px-5 py-2 rounded-full text-xs font-bold text-white shadow-sm transition-transform active:scale-95;
  background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%);

  &:disabled {
    opacity: 0.5;
  }
}

.no-more {
  @apply text-center py-4 text-xs text-slate-400;
}

.empty-state {
  @apply flex flex-col items-center justify-center py-20 text-slate-400;

  i {
    @apply text-6xl mb-4 opacity-40;
  }
}

html.dark {
  .mobile-search-result {
    background: #09090b;
  }

  .result-header {
    background: rgba(15, 15, 19, 0.94);
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }

  .header-back,
  .action-btn,
  .type-tag:not(.active),
  .mobile-play-all-btn {
    background: #1c1c22;
    border-color: rgba(255, 255, 255, 0.08);
    color: #fafafa;
  }

  .header-keyword,
  .error-title {
    color: #fafafa;
  }

  .load-more-error {
    background: #1c1c22;
    border-color: rgba(255, 197, 51, 0.25);
  }

  .load-more-error-text {
    color: #d4d4d8;
  }
}
</style>
