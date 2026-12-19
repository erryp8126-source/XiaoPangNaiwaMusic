export type NormalSearchErrorMode = 'none' | 'initial' | 'load-more';

export interface SearchSongLike {
  id?: string | number;
  source?: string;
}

export function buildFilteredSongQueue<T, R = T>(
  visibleSongs: readonly T[],
  formatSong?: (item: T) => R | null | undefined
): R[] {
  if (!Array.isArray(visibleSongs) || visibleSongs.length === 0) return [];
  if (!formatSong) return [...(visibleSongs as unknown as R[])];
  const queue: R[] = [];
  for (const song of visibleSongs) {
    const formatted = formatSong(song);
    if (formatted) queue.push(formatted);
  }
  return queue;
}

export function resolveSearchSinglePlay<
  T extends SearchSongLike,
  R extends SearchSongLike = T
>(params: {
  isSongSearch: boolean;
  visibleSongs: readonly T[];
  clickedItem: R;
  formatSong?: (item: T) => R | null | undefined;
}): { action: 'set-queue'; queue: R[]; target: R } | { action: 'add-next'; target: R } | { action: 'none' } {
  if (!params.isSongSearch) {
    return { action: 'add-next', target: params.clickedItem };
  }
  const queue = buildFilteredSongQueue(params.visibleSongs, params.formatSong);
  if (queue.length === 0) {
    return { action: 'none' };
  }
  const matched = queue.find(
    (song) =>
      String(song?.id ?? '') === String(params.clickedItem?.id ?? '') &&
      (!song?.source || !params.clickedItem?.source || song.source === params.clickedItem.source)
  );
  if (!matched) {
    return { action: 'none' };
  }
  return { action: 'set-queue', queue, target: matched };
}

export function resolveSearchPlayAll<T, R = T>(params: {
  isSongSearch: boolean;
  visibleSongs: readonly T[];
  formatSong?: (item: T) => R | null | undefined;
}): { queue: R[]; first: R } | null {
  if (!params.isSongSearch) return null;
  const queue = buildFilteredSongQueue(params.visibleSongs, params.formatSong);
  if (queue.length === 0) return null;
  return { queue, first: queue[0] };
}

export function assertValidNormalSearchResponse(data: any): Record<string, any> {
  if (!data || typeof data !== 'object') {
    throw new Error('Search response missing');
  }
  if (typeof data.code === 'number' && data.code !== 200) {
    throw new Error(`Search failed with code ${data.code}`);
  }
  if (!data.result || typeof data.result !== 'object') {
    throw new Error('Search result missing');
  }
  return data.result;
}

export function appendUniqueByKey<T>(
  existing: readonly T[],
  incoming: readonly T[],
  getKey: (item: T) => string
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const item of existing) {
    const key = getKey(item);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    merged.push(item);
  }
  for (const item of incoming) {
    const key = getKey(item);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    merged.push(item);
  }
  return merged;
}

export interface NormalSearchBuckets {
  songs: any[];
  albums: any[];
  mvs: any[];
  playlists: any[];
  djRadios: any[];
}

export function createEmptySearchBuckets(): NormalSearchBuckets {
  return {
    songs: [],
    albums: [],
    mvs: [],
    playlists: [],
    djRadios: []
  };
}

export function mergeSearchBuckets(
  previous: NormalSearchBuckets,
  incoming: NormalSearchBuckets,
  isLoadMore: boolean
): NormalSearchBuckets {
  const keyOf = (item: any) => (item?.id !== undefined && item?.id !== null ? String(item.id) : '');
  const base = isLoadMore ? previous : createEmptySearchBuckets();
  return {
    songs: appendUniqueByKey(base.songs || [], incoming.songs || [], keyOf),
    albums: appendUniqueByKey(base.albums || [], incoming.albums || [], keyOf),
    mvs: appendUniqueByKey(base.mvs || [], incoming.mvs || [], keyOf),
    playlists: appendUniqueByKey(base.playlists || [], incoming.playlists || [], keyOf),
    djRadios: appendUniqueByKey(base.djRadios || [], incoming.djRadios || [], keyOf)
  };
}

export function countSearchBuckets(buckets: NormalSearchBuckets | undefined): number {
  if (!buckets) return 0;
  return (
    (buckets.songs?.length || 0) +
    (buckets.albums?.length || 0) +
    (buckets.mvs?.length || 0) +
    (buckets.playlists?.length || 0) +
    (buckets.djRadios?.length || 0)
  );
}

export interface SearchViewFlags {
  showCatalogSuggestion: boolean;
  showExternalRetryBanner: boolean;
  showInitialError: boolean;
  showLoadMoreError: boolean;
  showEmptyState: boolean;
  showOfflineFilterEmpty: boolean;
  showNoMore: boolean;
}

export function resolveSearchViewFlags(params: {
  isExternal: boolean;
  isSongSearch: boolean;
  loading: boolean;
  isLoadingMore: boolean;
  rawCount: number;
  visibleCount: number;
  hasMore: boolean;
  catalogFailed: boolean;
  normalErrorMode: NormalSearchErrorMode;
  onlyOfflinePlayable: boolean;
  hasCompletedRequest: boolean;
}): SearchViewFlags {
  const isRawEmpty = params.rawCount === 0;
  const isVisibleEmpty = params.visibleCount === 0;

  if (params.isExternal) {
    const unavailable = params.catalogFailed;
    const showOfflineFilterEmpty =
      !params.loading && params.onlyOfflinePlayable && !isRawEmpty && isVisibleEmpty;
    return {
      showCatalogSuggestion: false,
      showExternalRetryBanner: unavailable,
      showInitialError: false,
      showLoadMoreError: false,
      showEmptyState: !params.loading && params.hasCompletedRequest && isRawEmpty && !unavailable,
      showOfflineFilterEmpty,
      showNoMore:
        !params.loading &&
        !params.isLoadingMore &&
        !params.hasMore &&
        !isRawEmpty &&
        !isVisibleEmpty &&
        !unavailable
    };
  }

  const showInitialError = !params.loading && params.normalErrorMode === 'initial' && isRawEmpty;
  const showLoadMoreError =
    !params.loading && !params.isLoadingMore && params.normalErrorMode === 'load-more' && !isRawEmpty;
  const showOfflineFilterEmpty =
    !params.loading &&
    params.isSongSearch &&
    params.onlyOfflinePlayable &&
    !isRawEmpty &&
    isVisibleEmpty;
  const showEmptyState =
    !params.loading &&
    params.hasCompletedRequest &&
    isRawEmpty &&
    params.normalErrorMode === 'none';
  const showNoMore =
    !params.loading &&
    !params.isLoadingMore &&
    params.hasCompletedRequest &&
    !isRawEmpty &&
    !isVisibleEmpty &&
    !params.hasMore &&
    params.normalErrorMode === 'none';

  return {
    showCatalogSuggestion:
      params.isSongSearch &&
      params.hasCompletedRequest &&
      !params.loading &&
      params.normalErrorMode === 'none',
    showExternalRetryBanner: false,
    showInitialError,
    showLoadMoreError,
    showEmptyState,
    showOfflineFilterEmpty,
    showNoMore
  };
}

export interface NormalSearchFetchParams {
  pageIndex: number;
  offset: number;
  limit: number;
  isLoadMore: boolean;
  isRetry: boolean;
}

export interface NormalSearchControllerState<TState> {
  data: TState;
  loading: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  hasCompletedRequest: boolean;
  errorMode: NormalSearchErrorMode;
  nextPageIndex: number;
  failedPageIndex: number | null;
}

export interface NormalSearchControllerOptions<TState> {
  pageSize?: number;
  readContext: () => readonly unknown[];
  emptyState: () => TState;
  mergeState: (previous: TState, incoming: TState, isLoadMore: boolean) => TState;
  onChange?: (snapshot: NormalSearchControllerState<TState>) => void;
}

export interface NormalSearchRunResult {
  ok: boolean;
  skipped?: boolean;
  stale?: boolean;
  error?: unknown;
}

export function createNormalSearchController<TState>(
  options: NormalSearchControllerOptions<TState>
) {
  const pageSize = options.pageSize ?? 30;
  let generation = 0;
  const invalidate = () => {
    generation++;
  };
  const startBatch = () => {
    const id = ++generation;
    const context = options.readContext();
    return () =>
      id === generation &&
      options.readContext().every((value, index) => value === context[index]);
  };

  const state: NormalSearchControllerState<TState> = {
    data: options.emptyState(),
    loading: false,
    isLoadingMore: false,
    hasMore: false,
    hasCompletedRequest: false,
    errorMode: 'none',
    nextPageIndex: 0,
    failedPageIndex: null
  };

  const emit = () => {
    options.onChange?.({ ...state });
  };

  const reset = (opts: { hasMore?: boolean } = {}) => {
    invalidate();
    state.data = options.emptyState();
    state.loading = false;
    state.isLoadingMore = false;
    state.hasMore = opts.hasMore ?? false;
    state.hasCompletedRequest = false;
    state.errorMode = 'none';
    state.nextPageIndex = 0;
    state.failedPageIndex = null;
    emit();
  };

  const run = async (
    mode: 'fresh' | 'load-more' | 'retry',
    fetcher: (req: NormalSearchFetchParams) => Promise<{ data: TState; hasMore: boolean }>
  ): Promise<NormalSearchRunResult> => {
    if (mode === 'load-more') {
      if (state.loading || state.isLoadingMore || !state.hasMore || state.errorMode !== 'none') {
        return { ok: false, skipped: true };
      }
    } else if (mode === 'retry') {
      if (state.loading || state.isLoadingMore || state.errorMode === 'none') {
        return { ok: false, skipped: true };
      }
    }

    let pageIndex = 0;
    let isLoadMore = false;
    let isRetry = false;

    if (mode === 'fresh') {
      pageIndex = 0;
      isLoadMore = false;
      isRetry = false;
      state.data = options.emptyState();
      state.loading = true;
      state.isLoadingMore = false;
      state.hasMore = true;
      state.hasCompletedRequest = false;
      state.errorMode = 'none';
      state.nextPageIndex = 0;
      state.failedPageIndex = null;
    } else if (mode === 'load-more') {
      pageIndex = state.nextPageIndex;
      isLoadMore = true;
      isRetry = false;
      state.isLoadingMore = true;
      state.errorMode = 'none';
    } else {
      const wasLoadMore = state.errorMode === 'load-more';
      pageIndex = state.failedPageIndex ?? (wasLoadMore ? state.nextPageIndex : 0);
      isLoadMore = wasLoadMore;
      isRetry = true;
      if (wasLoadMore) {
        state.isLoadingMore = true;
      } else {
        state.loading = true;
      }
      // 重试成功后再清除失败状态，避免翻页重试期间短暂显示曲库推荐。
    }

    emit();
    const isCurrent = startBatch();

    try {
      const result = await fetcher({
        pageIndex,
        offset: pageIndex * pageSize,
        limit: pageSize,
        isLoadMore,
        isRetry
      });
      if (!isCurrent()) {
        return { ok: false, stale: true };
      }
      state.data = options.mergeState(
        isLoadMore ? state.data : options.emptyState(),
        result.data,
        isLoadMore
      );
      state.hasMore = Boolean(result.hasMore);
      state.hasCompletedRequest = true;
      state.errorMode = 'none';
      state.failedPageIndex = null;
      state.nextPageIndex = pageIndex + 1;
      return { ok: true };
    } catch (error) {
      if (!isCurrent()) {
        return { ok: false, stale: true };
      }
      state.failedPageIndex = pageIndex;
      state.errorMode = isLoadMore ? 'load-more' : 'initial';
      return { ok: false, error };
    } finally {
      if (isCurrent()) {
        state.loading = false;
        state.isLoadingMore = false;
        emit();
      }
    }
  };

  return {
    getState: () => ({ ...state }),
    invalidate,
    reset,
    run
  };
}
