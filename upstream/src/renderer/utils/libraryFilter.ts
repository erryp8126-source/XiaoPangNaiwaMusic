export type LibrarySortKey = 'default' | 'name' | 'size' | 'time';
export type FilterableLibraryTab = 'downloaded' | 'local' | 'cached';

export interface FilterableLibraryItem {
  key: string;
  name?: string;
  artist?: string;
  album?: string;
  size?: number;
  timestamp?: number;
  isInvalid?: boolean;
}

export interface LibrarySortOption {
  value: LibrarySortKey;
  label: string;
}

export function hasRealSizeData(items: readonly FilterableLibraryItem[]): boolean {
  return items.some((item) => typeof item.size === 'number' && Number.isFinite(item.size) && item.size > 0);
}

export function hasRealTimeData(items: readonly FilterableLibraryItem[]): boolean {
  return items.some(
    (item) => typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) && item.timestamp > 0
  );
}

export function getAvailableLibrarySortOptions(
  items: readonly FilterableLibraryItem[]
): LibrarySortOption[] {
  const options: LibrarySortOption[] = [
    { value: 'default', label: '默认顺序' },
    { value: 'name', label: '按名称' }
  ];
  if (hasRealSizeData(items)) {
    options.push({ value: 'size', label: '按大小' });
  }
  if (hasRealTimeData(items)) {
    options.push({ value: 'time', label: '按时间' });
  }
  return options;
}

export function resolveEffectiveLibrarySort(
  requested: LibrarySortKey,
  items: readonly FilterableLibraryItem[]
): LibrarySortKey {
  const options = getAvailableLibrarySortOptions(items);
  return options.some((option) => option.value === requested) ? requested : 'default';
}

export function matchesLibraryQuery(item: FilterableLibraryItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const name = String(item.name || '').toLowerCase();
  const artist = String(item.artist || '').toLowerCase();
  const album = String(item.album || '').toLowerCase();
  if (name.includes(normalizedQuery) || artist.includes(normalizedQuery) || album.includes(normalizedQuery)) {
    return true;
  }
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return false;
  return tokens.every(
    (token) => name.includes(token) || artist.includes(token) || album.includes(token)
  );
}

export function filterAndSortLibraryItems<T extends FilterableLibraryItem>(
  items: readonly T[],
  query: string,
  sortBy: LibrarySortKey
): T[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const normalizedQuery = String(query || '').trim().toLowerCase();
  const filtered = normalizedQuery
    ? items.filter((item) => matchesLibraryQuery(item, normalizedQuery))
    : items.slice();

  const effectiveSort = resolveEffectiveLibrarySort(sortBy, items);
  if (effectiveSort === 'default') {
    return filtered;
  }

  const indexMap = new Map<T, number>();
  filtered.forEach((item, index) => indexMap.set(item, index));

  return filtered.slice().sort((a, b) => {
    if (effectiveSort === 'name') {
      const cmp = String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN', {
        numeric: true,
        sensitivity: 'base'
      });
      return cmp !== 0 ? cmp : (indexMap.get(a) ?? 0) - (indexMap.get(b) ?? 0);
    }
    if (effectiveSort === 'size') {
      const diff = (Number(b.size) || 0) - (Number(a.size) || 0);
      return diff !== 0 ? diff : (indexMap.get(a) ?? 0) - (indexMap.get(b) ?? 0);
    }
    if (effectiveSort === 'time') {
      const diff = (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0);
      return diff !== 0 ? diff : (indexMap.get(a) ?? 0) - (indexMap.get(b) ?? 0);
    }
    return 0;
  });
}

export function pruneSelectedKeys(
  selectedKeys: ReadonlySet<string>,
  visibleKeys: readonly string[]
): Set<string> {
  if (selectedKeys.size === 0 || visibleKeys.length === 0) return new Set();
  const visibleSet = new Set(visibleKeys);
  const next = new Set<string>();
  for (const key of selectedKeys) {
    if (visibleSet.has(key)) next.add(key);
  }
  return next;
}

export type LibraryBatchDeletePlan<T extends FilterableLibraryItem> =
  | { mode: 'none'; targets: T[]; totalCount: number }
  | { mode: 'delete-selected'; targets: T[]; totalCount: number }
  | { mode: 'clear-all-cache'; targets: T[]; totalCount: number }
  | { mode: 'blocked-partial-cache'; targets: T[]; totalCount: number };

export function resolveLibraryBatchDeletePlan<T extends FilterableLibraryItem>(params: {
  tab: FilterableLibraryTab;
  visibleItems: readonly T[];
  totalItems: readonly T[];
  selectedKeys: ReadonlySet<string>;
  isFiltered: boolean;
}): LibraryBatchDeletePlan<T> {
  const targets = params.visibleItems.filter((item) => params.selectedKeys.has(item.key));
  const totalCount = params.totalItems.length;
  if (targets.length === 0) {
    return { mode: 'none', targets: [], totalCount };
  }
  if (params.tab === 'cached') {
    if (params.isFiltered || targets.length < totalCount) {
      return { mode: 'blocked-partial-cache', targets, totalCount };
    }
    return { mode: 'clear-all-cache', targets, totalCount };
  }
  return { mode: 'delete-selected', targets, totalCount };
}

export function canClearAllAudioCache(params: {
  isFiltered: boolean;
  audioCacheBytes: number | null;
}): boolean {
  return !params.isFiltered && (params.audioCacheBytes ?? 0) > 0;
}
