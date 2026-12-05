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
        v-if="searchType === SEARCH_TYPE.MUSIC || searchType === SEARCH_TYPE.EXTERNAL"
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
        v-if="searchType === SEARCH_TYPE.MUSIC && !loading"
        class="mx-0 mb-3 flex items-center justify-between gap-2 rounded-2xl border border-amber-200/70 dark:border-amber-500/20 bg-amber-50/85 dark:bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200"
        @click="selectType(SEARCH_TYPE.EXTERNAL)"
      >
        <span class="truncate">搜不到原曲（如周杰伦）？点此切到「全网曲库」</span>
        <span class="flex-shrink-0 rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-white">
          全网曲库
        </span>
      </div>

      <button v-if="catalogViewState.showRetryBanner" type="button"
        class="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        :disabled="loading || isLoadingMore" @click="performSearch(false, true)">部分来源暂时不可用，点击重试</button>

      <!-- 加载中 -->
      <div v-if="loading && !results.length" class="loading-state">
        <n-spin size="medium" />
        <span class="ml-2">{{ t('search.loading.searching') }}</span>
      </div>

      <!-- 搜索结果 -->
      <div v-else-if="displayedResults.length" class="result-list">
        <!-- 歌曲搜索 -->
        <template v-if="searchType === SEARCH_TYPE.MUSIC || searchType === SEARCH_TYPE.EXTERNAL">
          <song-item
            v-for="item in displayedResults"
            :key="item.id"
            :item="item"
            :is-next="true"
            @play="handlePlay"
          />
        </template>

        <!-- 专辑/歌单/MV 搜索 -->
        <template v-else>
          <search-item v-for="item in displayedResults" :key="item.id" :item="item" class="mb-3" />
        </template>

        <!-- 加载更多 -->
        <div v-if="isLoadingMore" class="loading-more">
          <n-spin size="small" />
          <span class="ml-2">{{ t('search.loading.more') }}</span>
        </div>

        <!-- 没有更多 -->
        <div v-if="catalogViewState.showNoMore" class="no-more">
          {{ t('search.noMore') }}
        </div>
      </div>

      <!-- 无结果 -->
      <div v-else-if="catalogViewState.showEmptyState || (!loading && onlyOfflinePlayable && !displayedResults.length && !(searchType === SEARCH_TYPE.EXTERNAL && catalogFailed))" class="empty-state">
        <i :class="onlyOfflinePlayable ? 'ri-wifi-off-line' : 'ri-search-line'"></i>
        <span>{{
          onlyOfflinePlayable ? '当前搜索结果暂无离线可播歌曲' : t('comp.musicList.noSearchResults')
        }}</span>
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
import { catalogUnavailable, createSearchBatchGuard, mergeCatalogSongs, resolveCatalogViewState, type CatalogPages } from '@/utils/catalogSearchState';
import { toExternalSongResult } from '@/utils/externalTrack';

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
  if (
    (searchType.value !== SEARCH_TYPE.MUSIC && searchType.value !== SEARCH_TYPE.EXTERNAL) ||
    !onlyOfflinePlayable.value
  ) {
    return results.value;
  }
  return results.value.filter((item) => offlineStore.isOfflinePlayable(item));
});

// 分页
const ITEMS_PER_PAGE = 30;
const page = ref(1);
const hasMore = ref(true);
const isLoadingMore = ref(false);

// 执行搜索
const catalogFailed = ref(false);
const catalogViewState = computed(() =>
  resolveCatalogViewState({
    isExternal: searchType.value === SEARCH_TYPE.EXTERNAL,
    loading: loading.value,
    isResultEmpty: displayedResults.value.length === 0,
    hasMore: hasMore.value,
    catalogFailed: catalogFailed.value
  })
);
const searchBatch = createSearchBatchGuard(() => [route.name, route.query.keyword, route.query.type, searchType.value]);
let previousCatalogSongs: typeof results.value = [];
let providerPages: CatalogPages | null = null;
let lastCatalogRequest: { page: number; cursors: CatalogPages | null } = { page: 1, cursors: null };

const performSearch = async (isLoadMore = false, retry = false) => {
  const keywords = keyword.value;
  const type = searchType.value;
  if (!keywords) return;

  if (isLoadMore && !retry && loading.value) return;
  if (retry && (loading.value || isLoadingMore.value)) return;
  if (!isLoadMore && !retry) {
    catalogFailed.value = false;
    providerPages = null;
    isLoadingMore.value = false;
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
    // 全网曲库搜索
    if (type === SEARCH_TYPE.EXTERNAL) {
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
      if (data?.code !== 200) throw new Error("Catalog search unavailable");
      catalogFailed.value = catalogUnavailable(data.result?.providers);
      providerPages = data.result?.nextPages ?? null;
      const rawSongs: any[] = Array.isArray(data?.result?.songs) ? data.result.songs : [];
      results.value = mergeCatalogSongs(previousCatalogSongs,
        rawSongs.map((song) => toExternalSongResult(song)));

      hasMore.value = Boolean(data?.result?.hasMore);
      page.value = requested.page + 1;
      return;
    }
    // 歌曲搜索
    else if (type === SEARCH_TYPE.MUSIC) {
      const { data } = await getSearch({
        keywords,
        type,
        limit: ITEMS_PER_PAGE,
        offset: (page.value - 1) * ITEMS_PER_PAGE
      });
      if (!current()) return;

      const songs = (data.result.songs || []).map((item: any) => ({
        ...item,
        picUrl: item.al?.picUrl,
        artists: item.ar,
        source: 'netease'
      }));

      if (isLoadMore || retry) {
        results.value = [...results.value, ...songs];
      } else {
        results.value = songs;
      }

      hasMore.value = songs.length === ITEMS_PER_PAGE;
    }
    // 专辑搜索
    else if (type === SEARCH_TYPE.ALBUM) {
      const { data } = await getSearch({
        keywords,
        type,
        limit: ITEMS_PER_PAGE,
        offset: (page.value - 1) * ITEMS_PER_PAGE
      });
      if (!current()) return;

      const albums = (data.result.albums || []).map((item: any) => ({
        ...item,
        desc: `${item.artist?.name || ''} ${item.company || ''}`,
        type: 'album'
      }));

      if (isLoadMore || retry) {
        results.value = [...results.value, ...albums];
      } else {
        results.value = albums;
      }

      hasMore.value = albums.length === ITEMS_PER_PAGE;
    }
    // 歌单搜索
    else if (type === SEARCH_TYPE.PLAYLIST) {
      const { data } = await getSearch({
        keywords,
        type,
        limit: ITEMS_PER_PAGE,
        offset: (page.value - 1) * ITEMS_PER_PAGE
      });
      if (!current()) return;

      const playlists = (data.result.playlists || []).map((item: any) => ({
        ...item,
        picUrl: item.coverImgUrl,
        playCount: item.playCount,
        desc: item.creator?.nickname || '',
        type: 'playlist'
      }));

      if (isLoadMore || retry) {
        results.value = [...results.value, ...playlists];
      } else {
        results.value = playlists;
      }

      hasMore.value = playlists.length === ITEMS_PER_PAGE;
    }
    // MV 搜索
    else if (type === SEARCH_TYPE.MV) {
      const { data } = await getSearch({
        keywords,
        type,
        limit: ITEMS_PER_PAGE,
        offset: (page.value - 1) * ITEMS_PER_PAGE
      });
      if (!current()) return;

      const mvs = (data.result.mvs || []).map((item: any) => ({
        ...item,
        picUrl: item.cover,
        playCount: item.playCount,
        desc: item.artists?.map((artist: any) => artist.name).join('/') || '',
        type: 'mv'
      }));

      if (isLoadMore || retry) {
        results.value = [...results.value, ...mvs];
      } else {
        results.value = mvs;
      }

      hasMore.value = mvs.length === ITEMS_PER_PAGE;
    }

    page.value++;
  } catch (error) {
    if (!current()) return;
    if (type === SEARCH_TYPE.EXTERNAL) catalogFailed.value = true;
    console.error('搜索失败:', error);
  } finally {
    if (current()) {
      loading.value = false;
      isLoadingMore.value = false;
    }
  }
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
    performSearch(true);
  }
};

// 播放音乐：将当前搜索歌曲列表设为播放队列，保证播完自动连播下一首
const handlePlay = (item: any) => {
  if (
    (searchType.value === SEARCH_TYPE.MUSIC || searchType.value === SEARCH_TYPE.EXTERNAL) &&
    results.value.length > 0
  ) {
    playerStore.setPlayList(results.value);
  } else {
    playerStore.addToNextPlay(item);
  }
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
      loading.value = isLoadingMore.value = false;
      return;
    }
    keyword.value = typeof query.keyword === 'string' ? query.keyword : '';
    searchType.value = Number(query.type) || searchStore.searchType || 1;
    if (keyword.value) {
      void performSearch();
    } else {
      searchBatch.invalidate();
      loading.value = isLoadingMore.value = catalogFailed.value = false;
      results.value = [];
      hasMore.value = false;
    }
  }
);

onMounted(() => {
  if (keyword.value) {
    performSearch();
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

.loading-state {
  @apply flex flex-col items-center justify-center py-20 text-slate-500;
}

.result-list {
  @apply pb-36 space-y-1;
}

.loading-more {
  @apply flex justify-center items-center py-4 text-slate-500;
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
  .type-tag:not(.active) {
    background: #1c1c22;
    border-color: rgba(255, 255, 255, 0.08);
    color: #fafafa;
  }

  .header-keyword {
    color: #fafafa;
  }
}
</style>
