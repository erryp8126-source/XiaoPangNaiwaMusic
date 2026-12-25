<template>
  <div class="my-library-page h-full w-full flex flex-col bg-transparent overflow-hidden">
    <!-- 顶部标题、账号入口与快捷操作卡片 -->
    <div class="flex-shrink-0 page-padding pt-2.5 pb-1.5 space-y-2.5">
      <div
        class="rounded-[22px] p-3.5 sm:p-4 bg-white/88 dark:bg-[#131316]/95 backdrop-blur-xl border border-sky-100/80 dark:border-white/[0.08] shadow-[0_6px_22px_rgba(82,134,168,0.08)] dark:shadow-[0_8px_24px_rgba(0,0,0,0.45)] space-y-2.5"
      >
        <!-- 第一行：标题与轻量账号胶囊 -->
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <h1 class="text-lg md:text-xl font-extrabold text-slate-900 dark:text-[#FAFAFA] tracking-tight whitespace-nowrap">
              我的音乐
            </h1>
            <span
              v-if="invalidFileCount > 0"
              class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 whitespace-nowrap"
            >
              {{ invalidFileCount }} 项失效
            </span>
          </div>

          <button
            type="button"
            class="account-entry-pill px-2.5 py-1.5 rounded-full text-xs font-semibold flex items-center gap-1.5 flex-shrink-0 whitespace-nowrap active:scale-95 transition-all bg-slate-100/90 text-slate-700 hover:bg-slate-200/80 dark:bg-[#1C1C22] dark:text-[#FAFAFA] dark:border dark:border-white/[0.08]"
            @click="goToUserAccount"
          >
            <img
              v-if="userStore.user?.avatarUrl"
              :src="getImgUrl(userStore.user.avatarUrl, '50y50')"
              alt=""
              class="w-4 h-4 rounded-full object-cover flex-shrink-0"
            />
            <i v-else class="ri-user-smile-line text-sm text-amber-500 dark:text-[#FFC533] flex-shrink-0"></i>
            <span class="max-w-[76px] truncate">{{ userStore.user?.nickname || '账号' }}</span>
          </button>
        </div>

        <!-- 第二行：横向完整展示存储统计信息 -->
        <div class="flex items-center gap-x-2 gap-y-1 flex-wrap text-xs text-slate-500 dark:text-[#A1A1AA]">
          <span class="whitespace-nowrap">
            总存储占用
            <b class="text-slate-800 dark:text-[#FAFAFA] font-extrabold">{{ totalStorageText }}</b>
          </span>
          <span class="opacity-40">·</span>
          <span class="whitespace-nowrap">已下载 {{ formatBytes(downloadedTotalBytes) }}</span>
          <span class="opacity-40">·</span>
          <span class="whitespace-nowrap">{{ isElectron ? '本机音乐' : '手机本地' }} {{ formatBytes(localTotalBytes) }}</span>
          <template v-if="nativeCapabilities.supportsAudioCache">
            <span class="opacity-40">·</span>
            <span class="whitespace-nowrap">缓存 {{ audioCacheBytes === null ? '—' : formatBytes(audioCacheBytes) }}</span>
          </template>
        </div>

        <!-- 第三行：高频快捷操作条（平台绑定 + 导入歌单 + 分页主操作） -->
        <div class="flex items-center flex-wrap gap-2">
          <button
            type="button"
            class="platform-bind-pill px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition-all bg-slate-100/90 text-slate-700 hover:bg-slate-200/80 dark:bg-[#1C1C22] dark:text-[#FAFAFA] dark:border dark:border-white/[0.08]"
            @click="showPlatformBindCardModal = true"
          >
            <i class="ri-links-line text-sm text-emerald-500 flex-shrink-0"></i>
            <span>平台绑定</span>
            <span
              v-if="boundExtensionCount > 0"
              class="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500 text-white leading-none"
            >
              {{ boundExtensionCount }}
            </span>
          </button>

          <button
            type="button"
            class="import-playlist-pill px-3.5 py-1.5 rounded-full text-xs font-extrabold text-white shadow-sm inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition-all"
            style="background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%)"
            @click="openCrossPlatformImport"
          >
            <i class="ri-download-cloud-2-line text-sm flex-shrink-0"></i>
            <span>导入歌单</span>
          </button>

          <button
            v-if="showSelfHostedEntry"
            type="button"
            class="selfhosted-library-pill px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition-all bg-slate-100/90 text-slate-700 hover:bg-slate-200/80 dark:bg-[#1C1C22] dark:text-[#FAFAFA] dark:border dark:border-white/[0.08]"
            @click="showSelfHostedLibraryModal = true"
          >
            <i class="ri-hard-drive-2-line text-sm text-sky-500 flex-shrink-0"></i>
            <span>私有曲库</span>
            <span
              v-if="selfHostedServerCount > 0"
              class="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-sky-500 text-white leading-none"
            >
              {{ selfHostedServerCount }}
            </span>
          </button>

          <button
            v-if="primaryActionLabel && activeTab !== 'playlists'"
            type="button"
            class="px-3 py-1.5 rounded-full text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition-all bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1C1C22] dark:text-zinc-200"
            @click="handlePrimaryAction"
          >
            <i :class="primaryActionIcon" class="text-sm flex-shrink-0"></i>
            <span>{{ primaryActionLabel }}</span>
          </button>
        </div>

        <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button
            v-for="tab in libraryTabs"
            :key="tab.id"
            type="button"
            class="px-3 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition-all active:scale-95 flex items-center gap-1"
            :class="
              activeTab === tab.id
                ? 'bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404] shadow-sm'
                : 'bg-slate-100/90 text-slate-600 dark:bg-[#1C1C22] dark:text-[#A1A1AA] hover:bg-slate-200/70 dark:hover:bg-[#27272F]'
            "
            @click="switchTab(tab.id)"
          >
            <span>{{ tab.label }}</span>
            <span class="text-[10px] opacity-75 tabular-nums">{{ tab.count }}</span>
          </button>
        </div>
      </div>

      <!-- 批量管理条与本地筛选/排序条（仅在已下载 / 手机音乐 / 已缓存标签显示） -->
      <div
        v-if="canBatchDeleteCurrentTab"
        class="space-y-2 px-1"
      >
        <div
          v-if="currentRawItems.length > 0 || isCurrentTabFiltered"
          class="flex flex-col sm:flex-row sm:items-center gap-2"
        >
          <div class="relative flex-1 min-w-0">
            <i
              class="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400 dark:text-[#71717A] pointer-events-none"
              aria-hidden="true"
            ></i>
            <input
              v-model="currentFilterQuery"
              type="search"
              autocomplete="off"
              spellcheck="false"
              :aria-label="`筛选${currentTabDisplayName}`"
              placeholder="搜索歌名、歌手或专辑"
              class="w-full h-9 pl-9 pr-8 rounded-full text-xs bg-white/88 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] placeholder:text-slate-400 dark:placeholder:text-[#71717A] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-amber-400 dark:focus:border-[#FFC533] transition-colors"
            />
            <button
              v-if="currentFilterQuery"
              type="button"
              aria-label="清除搜索"
              class="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center text-slate-400 hover:text-slate-600 dark:text-[#A1A1AA] dark:hover:text-white transition-colors"
              @click="clearCurrentFilter"
            >
              <i class="ri-close-line text-sm" aria-hidden="true"></i>
            </button>
          </div>

          <div
            class="flex items-center gap-1.5 overflow-x-auto no-scrollbar sm:flex-shrink-0"
            role="group"
            aria-label="排序方式"
          >
            <button
              v-for="option in availableSortOptions"
              :key="option.value"
              type="button"
              :aria-pressed="effectiveSortBy === option.value"
              class="px-2.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all active:scale-95 border"
              :class="
                effectiveSortBy === option.value
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#FFC533] dark:text-[#1E1404] dark:border-[#FFC533]'
                  : 'bg-white/80 dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA] hover:bg-slate-100 dark:hover:bg-[#27272F]'
              "
              @click="setCurrentSort(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="px-3 py-1 rounded-full text-xs font-bold transition-colors border"
              :class="
                batchMode
                  ? 'bg-amber-500/15 border-amber-400/50 text-amber-700 dark:text-[#FFC533]'
                  : 'bg-white/80 dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
              "
              @click="toggleBatchMode"
            >
              <i class="ri-checkbox-multiple-line mr-1"></i>
              {{ batchMode ? '完成管理' : activeTab === 'downloaded' ? '批量删除' : '批量管理' }}
            </button>

            <button
              v-if="batchMode && currentSelectableKeys.length > 0"
              type="button"
              class="px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 dark:bg-[#1C1C22] text-slate-600 dark:text-[#A1A1AA]"
              @click="toggleSelectAll"
            >
              {{ isAllSelected ? '取消全选' : isCurrentTabFiltered ? '全选当前结果' : '全选' }}
            </button>

            <button
              v-if="!batchMode && activeTab === 'local'"
              type="button"
              class="px-2.5 py-1 rounded-full text-xs font-semibold bg-white/80 dark:bg-[#1C1C22] border border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]"
              :disabled="localMusicStore.scanning"
              @click="handleImportOrScanLocal"
            >
              <i
                class="mr-1"
                :class="localMusicStore.scanning ? 'ri-loader-4-line animate-spin' : 'ri-folder-add-line'"
              ></i>
              {{ localMusicStore.scanning ? '扫描中...' : '导入/扫描' }}
            </button>

            <button
              v-if="!batchMode && activeTab === 'cached' && showClearAllCacheButton"
              type="button"
              class="px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300"
              @click="handleClearAllAudioCache"
            >
              <i class="ri-delete-bin-line mr-1"></i>一键清空缓存
            </button>

            <span
              v-if="isCurrentTabFiltered && currentRawItems.length > 0"
              class="text-[11px] text-slate-500 dark:text-[#A1A1AA] tabular-nums"
            >
              已筛选 {{ currentVisibleItems.length }} / {{ currentRawItems.length }}
            </span>
          </div>

          <button
            v-if="batchMode && selectedKeys.size > 0"
            type="button"
            class="px-3.5 py-1.5 rounded-full text-xs font-extrabold bg-rose-500 hover:bg-rose-600 text-white shadow-sm active:scale-95 transition-all"
            @click="confirmBatchDelete"
          >
            {{ t(`download.batch.${activeTab}.confirm`) }} ({{ selectedKeys.size }})
          </button>
        </div>
      </div>
    </div>

    <!-- 内容区 -->
    <div class="flex-1 min-h-0 overflow-hidden page-padding" :class="isElectron ? 'pb-4' : 'pb-32'">
      <!-- Tab 1: 收藏（复用现有 Favorite 视图并统一来源徽标，永不受批量删文件影响） -->
      <div
        v-if="activeTab === 'favorite'"
        class="h-full rounded-[24px] overflow-hidden bg-white/80 dark:bg-[#131316] border border-sky-100/70 dark:border-white/[0.08]"
      >
        <favorite-view class="h-full" show-origin />
      </div>

      <!-- Tab 2: 已下载 -->
      <n-scrollbar v-else-if="activeTab === 'downloaded'" class="h-full">
        <div v-if="loadingDownloaded" class="py-16 flex justify-center">
          <n-spin size="medium" />
        </div>
        <div v-else-if="downloadedItems.length === 0" class="py-16 text-center space-y-2">
          <i class="ri-download-cloud-2-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">暂无已下载歌曲</p>
          <p class="text-xs text-slate-400 dark:text-[#71717A]">在播放页或歌单菜单中点击下载，即可离线随心畅听</p>
        </div>
        <div v-else-if="visibleDownloadedItems.length === 0" class="py-16 text-center space-y-3">
          <i class="ri-search-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">未找到匹配的已下载歌曲</p>
          <button
            type="button"
            class="px-4 py-1.5 rounded-full text-xs font-bold bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404] active:scale-95 transition-all"
            @click="clearCurrentFilter"
          >
            清除筛选
          </button>
        </div>
        <div v-else class="space-y-2 pb-16">
          <div
            v-for="item in visibleDownloadedItems"
            :key="item.key"
            class="flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
            @click="batchMode ? toggleSelect(item.key) : playDownloadedItem(item)"
          >
            <div
              v-if="batchMode"
              class="w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors"
              :class="
                selectedKeys.has(item.key)
                  ? 'bg-amber-500 border-amber-500 text-white'
                  : 'border-slate-300 dark:border-zinc-600'
              "
            >
              <i v-if="selectedKeys.has(item.key)" class="ri-check-line text-xs"></i>
            </div>
            <div class="w-11 h-11 rounded-xl bg-sky-500/10 text-sky-600 dark:text-sky-300 flex items-center justify-center flex-shrink-0 overflow-hidden">
              <playlist-cover :src="item.picUrl" size="100y100" compact />
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                  {{ item.name }}
                </span>
                <track-origin-tag origin="downloaded" />
                <span
                  class="px-1.5 py-0.5 rounded text-[10px] font-bold flex-shrink-0 bg-amber-500/15 text-amber-700 dark:text-[#FFC533]"
                >
                  {{ item.qualityLabel }}
                </span>
                <span
                  v-if="item.isInvalid"
                  class="px-1.5 py-0.5 rounded text-[10px] font-bold flex-shrink-0 bg-rose-500/15 text-rose-600 dark:text-rose-300"
                >
                  文件已失效
                </span>
              </div>
              <div class="text-xs text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                {{ item.artist }} · {{ formatBytes(item.size) }}
              </div>
            </div>
            <i v-if="!batchMode" class="ri-play-circle-line text-xl text-amber-500 dark:text-[#FFC533] flex-shrink-0"></i>
          </div>
        </div>
      </n-scrollbar>

      <!-- Tab 3: 手机音乐（本地扫描） -->
      <n-scrollbar v-else-if="activeTab === 'local'" class="h-full">
        <div v-if="localItems.length === 0" class="py-16 text-center space-y-3">
          <i class="ri-folder-music-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">还没有导入{{ isElectron ? '本地音乐' : '手机音乐' }}</p>
          <button
            type="button"
            class="px-5 py-2 rounded-full text-xs font-extrabold text-white shadow-md"
            style="background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%)"
            @click="handleImportOrScanLocal"
          >
            <i class="ri-folder-add-line mr-1"></i>扫描 / 导入本地音乐
          </button>
        </div>
        <div v-else-if="visibleLocalItems.length === 0" class="py-16 text-center space-y-3">
          <i class="ri-search-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">未找到匹配的{{ isElectron ? '本地音乐' : '手机音乐' }}</p>
          <button
            type="button"
            class="px-4 py-1.5 rounded-full text-xs font-bold bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404] active:scale-95 transition-all"
            @click="clearCurrentFilter"
          >
            清除筛选
          </button>
        </div>
        <div v-else class="space-y-2 pb-16">
          <div
            v-for="item in visibleLocalItems"
            :key="item.key"
            class="flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
            @click="batchMode ? toggleSelect(item.key) : playLocalItem(item)"
          >
            <div
              v-if="batchMode"
              class="w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors"
              :class="
                selectedKeys.has(item.key)
                  ? 'bg-amber-500 border-amber-500 text-white'
                  : 'border-slate-300 dark:border-zinc-600'
              "
            >
              <i v-if="selectedKeys.has(item.key)" class="ri-check-line text-xs"></i>
            </div>
            <div class="w-11 h-11 rounded-xl bg-amber-500/10 text-amber-600 dark:text-[#FFC533] flex items-center justify-center flex-shrink-0 overflow-hidden">
              <playlist-cover :src="item.picUrl" size="100y100" compact />
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                  {{ item.name }}
                </span>
                <track-origin-tag origin="local" />
                <span
                  class="px-1.5 py-0.5 rounded text-[10px] font-bold flex-shrink-0 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                >
                  {{ item.qualityLabel }}
                </span>
                <span
                  v-if="item.isInvalid"
                  class="px-1.5 py-0.5 rounded text-[10px] font-bold flex-shrink-0 bg-rose-500/15 text-rose-600 dark:text-rose-300"
                >
                  文件已失效
                </span>
              </div>
              <div class="text-xs text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                {{ item.artist }} · {{ formatBytes(item.size) }}
              </div>
            </div>
            <i v-if="!batchMode" class="ri-play-circle-line text-xl text-amber-500 dark:text-[#FFC533] flex-shrink-0"></i>
          </div>
        </div>
      </n-scrollbar>

      <!-- Tab 4: 已缓存 -->
      <n-scrollbar v-else-if="activeTab === 'cached'" class="h-full">
        <div v-if="cachedItems.length === 0" class="py-16 text-center space-y-2">
          <i class="ri-hard-drive-2-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">暂无边听边缓存记录</p>
          <p class="text-xs text-slate-400 dark:text-[#71717A]">
            {{
              nativeCapabilities.supportsAudioCache
                ? '听过的在线歌曲会自动缓存在本机，二次播放秒开且省流量'
                : '当前平台暂未开启磁盘音频缓存，可使用「已下载」与「手机音乐」实现离线畅听'
            }}
          </p>
        </div>
        <div v-else-if="visibleCachedItems.length === 0" class="py-16 text-center space-y-3">
          <i class="ri-search-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">未找到匹配的已缓存歌曲</p>
          <button
            type="button"
            class="px-4 py-1.5 rounded-full text-xs font-bold bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404] active:scale-95 transition-all"
            @click="clearCurrentFilter"
          >
            清除筛选
          </button>
        </div>
        <div v-else class="space-y-2 pb-16">
          <div
            v-for="item in visibleCachedItems"
            :key="item.key"
            class="flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
            @click="batchMode ? toggleSelect(item.key) : playCachedItem(item)"
          >
            <div
              v-if="batchMode"
              class="w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors"
              :class="
                selectedKeys.has(item.key)
                  ? 'bg-amber-500 border-amber-500 text-white'
                  : 'border-slate-300 dark:border-zinc-600'
              "
            >
              <i v-if="selectedKeys.has(item.key)" class="ri-check-line text-xs"></i>
            </div>
            <div class="w-11 h-11 rounded-xl bg-sky-500/10 text-sky-600 dark:text-sky-300 flex items-center justify-center flex-shrink-0 overflow-hidden">
              <playlist-cover :src="item.picUrl" size="100y100" compact />
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                  {{ item.name }}
                </span>
                <track-origin-tag origin="cached" />
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold flex-shrink-0 bg-sky-500/15 text-sky-700 dark:text-sky-300">
                  {{ item.qualityLabel }}
                </span>
              </div>
              <div class="text-xs text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                {{ item.artist }}
              </div>
            </div>
            <i v-if="!batchMode" class="ri-play-circle-line text-xl text-sky-500 flex-shrink-0"></i>
          </div>
        </div>
      </n-scrollbar>

      <!-- Tab 5: 最近播放 -->
      <n-scrollbar v-else-if="activeTab === 'recent'" class="h-full">
        <div v-if="recentItems.length === 0" class="py-16 text-center space-y-2">
          <i class="ri-history-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">暂无最近播放记录</p>
        </div>
        <div v-else class="space-y-2 pb-16">
          <div
            v-for="song in recentItems"
            :key="song.id"
            class="recent-track-row flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
            :class="{ 'is-offline-unavailable': offlineStore.isTrackUnavailableOffline(song) }"
            @click="playRecentSong(song)"
          >
            <div class="w-11 h-11 rounded-xl overflow-hidden bg-slate-100 dark:bg-[#1C1C22] flex-shrink-0">
              <playlist-cover :src="resolveSelfHostedCoverUrl(song)" size="100y100" compact />
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                  {{ song.name }}
                </span>
                <track-origin-tag :song="song" show-online />
              </div>
              <div class="text-xs text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                {{ formatArtists(song) }} · 听过 {{ song.count || 1 }} 次
              </div>
            </div>
            <i class="ri-play-circle-line text-xl text-amber-500 dark:text-[#FFC533] flex-shrink-0"></i>
          </div>
        </div>
      </n-scrollbar>

      <!-- Tab 6: 歌单（本地自建歌单 + 云端创建/收藏歌单） -->
      <n-scrollbar v-else class="h-full">
        <div v-if="loadingPlaylists" class="py-16 flex justify-center">
          <n-spin size="medium" />
        </div>
        <div v-else-if="customPlaylists.length === 0 && cloudPlaylists.length === 0" class="py-16 text-center space-y-3">
          <i class="ri-play-list-2-line text-4xl text-slate-300 dark:text-[#71717A]"></i>
          <p class="text-sm text-slate-500 dark:text-[#A1A1AA]">暂无自建或收藏歌单</p>
          <p class="text-xs text-slate-400 dark:text-[#71717A]">
            支持粘贴汽水 / QQ / 酷狗 / 酷我 / 网易云分享链接或文本清单，一键生成自建歌单
          </p>
          <div class="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              class="px-5 py-2 rounded-full text-xs font-extrabold text-white shadow-md active:scale-95 transition-all"
              style="background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%)"
              @click="showCrossPlatformImportModal = true"
            >
              导入外部歌单
            </button>
            <button
              v-if="!userStore.user"
              type="button"
              class="px-4 py-2 rounded-full text-xs font-semibold bg-slate-100/90 dark:bg-[#1C1C22] text-slate-700 dark:text-[#FAFAFA] border border-slate-200/70 dark:border-white/[0.08]"
              @click="goToUserAccount"
            >
              登录同步网易云歌单
            </button>
          </div>
        </div>
        <div v-else class="space-y-4 pb-16">
          <!-- 跨平台导入快捷条 -->
          <div class="flex items-center justify-between gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08]">
            <div class="min-w-0">
              <div class="text-xs font-bold text-slate-900 dark:text-[#FAFAFA]">
                跨平台歌单导入
              </div>
              <div class="text-[11px] text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                粘贴汽水 / QQ / 酷狗 / 酷我 / 网易云链接或文本列表
              </div>
            </div>
            <button
              type="button"
              class="px-3.5 py-1.5 rounded-full text-xs font-extrabold text-white shadow-sm active:scale-95 transition-all flex-shrink-0 flex items-center gap-1"
              style="background: linear-gradient(135deg, #ffc21c 0%, #eb8f00 100%)"
              @click="showCrossPlatformImportModal = true"
            >
              <i class="ri-download-cloud-2-line text-sm"></i>
              <span>导入外部歌单</span>
            </button>
          </div>
          <!-- 本地自建歌单 -->
          <div v-if="customPlaylists.length > 0" class="space-y-2">
            <div class="px-1 text-xs font-bold text-slate-500 dark:text-[#A1A1AA] flex items-center justify-between">
              <span>本地自建歌单</span>
              <span>{{ customPlaylists.length }} 个</span>
            </div>
            <div
              v-for="pl in customPlaylists"
              :key="pl.id"
              class="flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
              @click="openCustomPlaylist(pl)"
            >
              <div class="w-12 h-12 rounded-xl overflow-hidden bg-amber-500/10 text-amber-500 dark:text-[#FFC533] flex items-center justify-center flex-shrink-0">
                <playlist-cover
                  :src="pl.tracks?.[0]?.picUrl || pl.tracks?.[0]?.al?.picUrl"
                  size="100y100"
                  compact
                />
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                    {{ pl.name }}
                  </span>
                  <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/12 text-amber-700 dark:text-[#FFC533] border border-amber-500/20 flex-shrink-0">
                    自建
                  </span>
                </div>
                <div class="text-xs text-slate-500 dark:text-[#A1A1AA] mt-0.5">
                  {{ pl.tracks?.length || 0 }} 首歌曲
                </div>
              </div>
              <i class="ri-arrow-right-s-line text-lg text-slate-400 dark:text-[#71717A] flex-shrink-0"></i>
            </div>
          </div>

          <!-- 网易云创建与收藏歌单 -->
          <div v-if="cloudPlaylists.length > 0" class="space-y-2">
            <div class="px-1 text-xs font-bold text-slate-500 dark:text-[#A1A1AA] flex items-center justify-between">
              <span>云端创建与收藏歌单</span>
              <span>{{ cloudPlaylists.length }} 个</span>
            </div>
            <div
              v-for="item in cloudPlaylists"
              :key="item.id"
              class="flex items-center gap-3 p-3 rounded-2xl bg-white/85 dark:bg-[#131316] border border-slate-200/70 dark:border-white/[0.08] hover:bg-white dark:hover:bg-[#1C1C22] transition-all cursor-pointer"
              @click="openCloudPlaylist(item)"
            >
              <div class="w-12 h-12 rounded-xl overflow-hidden flex-shrink-0">
                <playlist-cover
                  :src="item.coverImgUrl || item.picUrl"
                  size="100y100"
                  :alt="item.name"
                  :seed="item.id || item.name"
                  compact
                />
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                    {{ item.name }}
                  </span>
                  <span
                    v-if="userStore.user && item.creator?.userId === userStore.user.userId"
                    class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-500/12 text-sky-700 dark:text-sky-300 border border-sky-500/20 flex-shrink-0"
                  >
                    创建
                  </span>
                </div>
                <div class="text-xs text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                  {{ item.trackCount || 0 }} 首 · {{ item.creator?.nickname || '网易云歌单' }}
                </div>
              </div>
              <i class="ri-arrow-right-s-line text-lg text-slate-400 dark:text-[#71717A] flex-shrink-0"></i>
            </div>
          </div>
        </div>
      </n-scrollbar>
    </div>

    <n-modal
      v-model:show="showPlatformBindCardModal"
      :z-index="12000"
      preset="card"
      title="多平台账号与绑定"
      style="width: min(560px, 94vw)"
    >
      <multi-platform-accounts-card @playlist-imported="handlePlatformPlaylistImported" />
    </n-modal>

    <cross-platform-import-modal
      v-model:show="showCrossPlatformImportModal"
      @imported="handlePlatformPlaylistImported"
    />

    <self-hosted-library-modal
      v-if="showSelfHostedEntry"
      v-model:show="showSelfHostedLibraryModal"
      @playlist-imported="handlePlatformPlaylistImported"
      @servers-changed="handleSelfHostedServersChanged"
      @track-downloaded="handleSelfHostedTrackDownloaded"
    />
  </div>
</template>

<script setup lang="ts">
import { useDialog, useMessage } from 'naive-ui';
import { computed, onActivated, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';

import { getUserPlaylist } from '@/api/user';
import { navigateToMusicList } from '@/components/common/MusicListNavigator';
import MultiPlatformAccountsCard from '@/components/account/MultiPlatformAccountsCard.vue';
import PlaylistCover from '@/components/common/PlaylistCover.vue';
import TrackOriginTag from '@/components/common/TrackOriginTag.vue';
import CrossPlatformImportModal from '@/components/playlist/CrossPlatformImportModal.vue';
import SelfHostedLibraryModal from '@/components/library/SelfHostedLibraryModal.vue';
import {
  isSelfHostedLibrarySupported,
  listSelfHostedServers,
  resolveSelfHostedCoverUrl
} from '@/utils/selfHostedLibrary';
import { trackSourcePreferenceStore } from '@/services/trackSourcePreference';
import { useFavoriteStore } from '@/store/modules/favorite';
import { useLocalMusicStore } from '@/store/modules/localMusic';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import { usePlayerStore } from '@/store/modules/player';
import { usePlayHistoryStore } from '@/store/modules/playHistory';
import { useUserStore } from '@/store/modules/user';
import type { SongResult } from '@/types/music';
import { getImgUrl, isElectron } from '@/utils';
import { toSongResult } from '@/utils/localMusicUtils';
import { getNativeCapabilities, getNativeIpc, isAndroid, triggerHaptic } from '@/utils/androidBridge';
import {
  canClearAllAudioCache,
  filterAndSortLibraryItems,
  getAvailableLibrarySortOptions,
  pruneSelectedKeys,
  resolveEffectiveLibrarySort,
  resolveLibraryBatchDeletePlan,
  type FilterableLibraryTab,
  type LibrarySortKey
} from '@/utils/libraryFilter';
import { inferPlaybackMetaFromUrl } from '@/utils/playbackMeta';
import FavoriteView from '@/views/favorite/index.vue';

defineOptions({
  name: 'Library'
});

type LibraryTab = 'favorite' | 'downloaded' | 'local' | 'cached' | 'recent' | 'playlists';

interface CustomPlaylistEntry {
  id: string;
  name: string;
  updatedAt?: number;
  tracks: SongResult[];
}

interface LibraryFileRow {
  key: string;
  id: string | number;
  name: string;
  artist: string;
  album: string;
  picUrl: string;
  size: number;
  timestamp: number;
  filePath: string;
  qualityLabel: string;
  isInvalid: boolean;
  rawSong: SongResult;
}

const CUSTOM_PLAYLISTS_STORAGE_KEY = 'xiaopang_custom_playlists_v1';

const route = useRoute();
const router = useRouter();
const message = useMessage();
const dialog = useDialog();
const { t } = useI18n();
const playerStore = usePlayerStore();
const platformAccountsStore = usePlatformAccountsStore();
const offlineStore = useOfflineAvailabilityStore();
const localMusicStore = useLocalMusicStore();
const playHistoryStore = usePlayHistoryStore();
const favoriteStore = useFavoriteStore();
const userStore = useUserStore();
const nativeCapabilities = getNativeCapabilities();

const activeTab = ref<LibraryTab>(offlineStore.isOffline ? 'downloaded' : 'favorite');
const showPlatformBindCardModal = ref(false);
const showCrossPlatformImportModal = ref(false);
const showSelfHostedEntry = isSelfHostedLibrarySupported();
const showSelfHostedLibraryModal = ref(false);
const selfHostedServerCount = ref(0);
const handleSelfHostedServersChanged = (count: number) => {
  selfHostedServerCount.value = Math.max(0, Number(count) || 0);
};
const handleSelfHostedTrackDownloaded = () => {
  void loadDownloadedFiles();
  void offlineStore.refresh();
};
const refreshSelfHostedServerCount = async () => {
  if (!showSelfHostedEntry) return;
  try {
    const list = await listSelfHostedServers();
    selfHostedServerCount.value = list.length;
  } catch {
    // 静默降级，不打扰主页面加载
  }
};
const boundExtensionCount = computed(
  () =>
    (platformAccountsStore.isBilibiliBound ? 1 : 0) +
    (platformAccountsStore.isQqBound ? 1 : 0)
);
const handlePlatformPlaylistImported = () => {
  loadCustomPlaylists();
  activeTab.value = 'playlists';
};
const batchMode = ref(false);
const selectedKeys = ref<Set<string>>(new Set());
const libraryFilterQuery = ref<Record<FilterableLibraryTab, string>>({
  downloaded: '',
  local: '',
  cached: ''
});
const librarySortBy = ref<Record<FilterableLibraryTab, LibrarySortKey>>({
  downloaded: 'default',
  local: 'default',
  cached: 'default'
});
const loadingDownloaded = ref(false);
const loadingPlaylists = ref(false);
const rawDownloadedList = ref<any[]>([]);
const customPlaylists = ref<CustomPlaylistEntry[]>([]);
const invalidPathSet = ref<Set<string>>(new Set());
const audioCacheBytes = ref<number | null>(null);

const formatBytes = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const formatArtists = (song: any): string => {
  const list = song?.ar || song?.artists || song?.song?.artists || [];
  if (Array.isArray(list) && list.length > 0) {
    return list.map((a: any) => a?.name).filter(Boolean).join(' / ');
  }
  return song?.artist || '未知歌手';
};

const inferQualityTag = (pathOrUrl?: string, existing?: any): string => {
  const meta = inferPlaybackMetaFromUrl(pathOrUrl, { existing });
  return meta.qualityLabel || '标准';
};

const refreshAudioCacheSize = () => {
  if (!nativeCapabilities.supportsAudioCache) return;
  const bytes = window.AlgerAndroid?.getAudioCacheSize?.();
  audioCacheBytes.value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
    ? bytes
    : null;
};

const loadCustomPlaylists = () => {
  try {
    const raw = localStorage.getItem(CUSTOM_PLAYLISTS_STORAGE_KEY);
    if (!raw) {
      customPlaylists.value = [];
      return;
    }
    const parsed = JSON.parse(raw);
    customPlaylists.value = Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.name === 'string')
      : [];
  } catch {
    customPlaylists.value = [];
  }
};

const ensureCloudPlaylistsLoaded = async () => {
  if (offlineStore.isOffline || !userStore.user?.userId || userStore.playList.length > 0) {
    return;
  }
  loadingPlaylists.value = true;
  try {
    const res = await getUserPlaylist(userStore.user.userId);
    if (Array.isArray(res?.data?.playlist)) {
      userStore.playList = res.data.playlist;
    }
  } catch {
    // 离线安静模式：拉取失败不打扰用户
  } finally {
    loadingPlaylists.value = false;
  }
};

const verifyFileExistence = async (paths: string[]) => {
  const ipc = getNativeIpc();
  if (!ipc || paths.length === 0) return;
  const nextInvalid = new Set(invalidPathSet.value);
  for (const p of paths.slice(0, 80)) {
    if (!p) continue;
    try {
      const exists = await ipc.invoke('check-file-exists', p);
      if (exists === false) nextInvalid.add(p);
      else nextInvalid.delete(p);
    } catch {
      // ignore check failure
    }
  }
  invalidPathSet.value = nextInvalid;
};

const loadDownloadedFiles = async () => {
  const ipc = getNativeIpc();
  if (!ipc) {
    rawDownloadedList.value = [];
    return;
  }
  loadingDownloaded.value = true;
  try {
    const res = await ipc.invoke('get-downloaded-music');
    if (!Array.isArray(res)) return;
    const list = res;
    rawDownloadedList.value = list;
    void verifyFileExistence(list.map((i: any) => String(i?.path || i?.filePath || '')).filter(Boolean));
  } catch (error) {
    console.warn('Failed to refresh downloaded tracks:', error);
  } finally {
    loadingDownloaded.value = false;
  }
};

const downloadedItems = computed<LibraryFileRow[]>(() =>
  rawDownloadedList.value.map((item: any, idx: number) => {
    const filePath = String(item.path || item.filePath || '');
    const playUrl = isElectron && filePath
      ? `local:///${encodeURIComponent(filePath)}`
      : item.playMusicUrl || (filePath ? `local:///${encodeURIComponent(filePath)}` : '');
    const name = item.displayName || item.name || item.filename || `已下载歌曲 ${idx + 1}`;
    const size = Number(item.size) || 0;
    const album = String(item.al?.name || item.album || '');
    const timestamp =
      Number(item.downloadTime || item.downloadedAt || item.modifiedTime || item.mtime || 0) || 0;
    const isInvalid = !filePath || size <= 0 || invalidPathSet.value.has(filePath);
    const songSource = (item.source || 'netease') as SongResult['source'];
    const resolvedCover = resolveSelfHostedCoverUrl({
      picUrl: item.picUrl || '',
      al: item.al,
      selfHostedTrack: item.selfHostedTrack
    });
    const rawSong: SongResult = {
      id: item.id || `dl_${idx}_${name}`,
      name,
      picUrl: resolvedCover,
      ar: item.ar || [{ id: 0, name: item.artist || '已下载音乐' }],
      al: item.al
        ? { ...item.al, picUrl: resolvedCover || item.al.picUrl || '' }
        : { id: 0, name: album || '已下载', picUrl: resolvedCover },
      dt: Number(item.duration || item.dt || 0),
      count: 0,
      playMusicUrl: playUrl,
      isDownloadedTrack: true,
      source: songSource,
      ...(item.selfHostedTrack ? { selfHostedTrack: { ...item.selfHostedTrack } } : {})
    };
    return {
      key: `dl:${filePath || rawSong.id}`,
      id: rawSong.id,
      name,
      artist: formatArtists(rawSong),
      album,
      picUrl: rawSong.picUrl || '',
      size,
      timestamp,
      filePath,
      qualityLabel: inferQualityTag(filePath || playUrl),
      isInvalid,
      rawSong
    };
  })
);

const localItems = computed<LibraryFileRow[]>(() =>
  localMusicStore.musicList.map((entry) => {
    const filePath = entry.filePath || '';
    const size = Number(entry.fileSize) || 0;
    const timestamp = Number(entry.modifiedTime) || 0;
    const isInvalid = !filePath || invalidPathSet.value.has(filePath);
    const rawSong = toSongResult(entry);
    return {
      key: `local:${entry.id}`,
      id: entry.id,
      name: entry.title || '未知歌曲',
      artist: entry.artist || '本地歌手',
      album: String(entry.album || ''),
      picUrl: entry.cover || '',
      size,
      timestamp,
      filePath,
      qualityLabel: inferQualityTag(filePath),
      isInvalid,
      rawSong
    };
  })
);

const cachedItems = computed<LibraryFileRow[]>(() => {
  if (audioCacheBytes.value === 0) return [];
  const historyMap = new Map<string, SongResult>();
  for (const s of playHistoryStore.musicHistory || []) {
    if (s?.id !== undefined && s?.id !== null) historyMap.set(String(s.id), s);
  }
  for (const s of playerStore.playList || []) {
    if (s?.id !== undefined && s?.id !== null && !historyMap.has(String(s.id))) {
      historyMap.set(String(s.id), s);
    }
  }
  const rows: LibraryFileRow[] = [];
  for (const cachedId of offlineStore.cachedIds) {
    const matched = historyMap.get(String(cachedId));
    if (matched) {
      const album = String(
        matched.al?.name ||
          (typeof (matched as any).album === 'string'
            ? (matched as any).album
            : (matched as any).album?.name) ||
          ''
      );
      const timestamp = Number((matched as any).lastPlayTime || 0) || 0;
      rows.push({
        key: `cache:${cachedId}`,
        id: matched.id,
        name: matched.name || `缓存曲目 #${cachedId}`,
        artist: formatArtists(matched),
        album,
        picUrl: matched.picUrl || matched.al?.picUrl || '',
        size: 0,
        timestamp,
        filePath: '',
        qualityLabel: inferQualityTag(matched.playMusicUrl, matched.playbackMeta),
        isInvalid: false,
        rawSong: matched
      });
    }
  }
  return rows;
});

const visibleDownloadedItems = computed<LibraryFileRow[]>(() =>
  filterAndSortLibraryItems(
    downloadedItems.value,
    libraryFilterQuery.value.downloaded,
    librarySortBy.value.downloaded
  )
);

const visibleLocalItems = computed<LibraryFileRow[]>(() =>
  filterAndSortLibraryItems(
    localItems.value,
    libraryFilterQuery.value.local,
    librarySortBy.value.local
  )
);

const visibleCachedItems = computed<LibraryFileRow[]>(() =>
  filterAndSortLibraryItems(
    cachedItems.value,
    libraryFilterQuery.value.cached,
    librarySortBy.value.cached
  )
);

const recentItems = computed(() => playHistoryStore.musicHistory || []);
const cloudPlaylists = computed(() => userStore.playList || []);

const downloadedTotalBytes = computed(() =>
  downloadedItems.value.reduce((acc, i) => acc + (i.size || 0), 0)
);
const localTotalBytes = computed(() =>
  localItems.value.reduce((acc, i) => acc + (i.size || 0), 0)
);
const totalStorageText = computed(() =>
  nativeCapabilities.supportsAudioCache && audioCacheBytes.value === null
    ? '—'
    : formatBytes(downloadedTotalBytes.value + localTotalBytes.value + (audioCacheBytes.value ?? 0))
);
const invalidFileCount = computed(
  () =>
    downloadedItems.value.filter((i) => i.isInvalid).length +
    localItems.value.filter((i) => i.isInvalid).length
);

const libraryTabs = computed<Array<{ id: LibraryTab; label: string; count: number }>>(() => [
  { id: 'recent', label: '最近播放', count: recentItems.value.length },
  {
    id: 'playlists',
    label: '歌单',
    count: customPlaylists.value.length + cloudPlaylists.value.length
  },
  { id: 'downloaded', label: '已下载', count: downloadedItems.value.length },
  { id: 'favorite', label: '我喜欢的歌曲', count: favoriteStore.favoriteList.length + favoriteStore.deviceFavorites.length },
  { id: 'local', label: isElectron ? '本地音乐' : '手机音乐', count: localItems.value.length },
  ...isElectron ? [] : [{ id: 'cached' as const, label: '已缓存', count: cachedItems.value.length }]
]);

const canBatchDeleteCurrentTab = computed(
  () => activeTab.value === 'downloaded' || activeTab.value === 'local' || activeTab.value === 'cached'
);

const currentFilterableTab = computed<FilterableLibraryTab | null>(() =>
  canBatchDeleteCurrentTab.value ? (activeTab.value as FilterableLibraryTab) : null
);

const currentTabDisplayName = computed(() => {
  if (activeTab.value === 'downloaded') return '已下载';
  if (activeTab.value === 'local') return isElectron ? '本地音乐' : '手机音乐';
  if (activeTab.value === 'cached') return '已缓存';
  return '';
});

const currentRawItems = computed<LibraryFileRow[]>(() => {
  if (activeTab.value === 'downloaded') return downloadedItems.value;
  if (activeTab.value === 'local') return localItems.value;
  if (activeTab.value === 'cached') return cachedItems.value;
  return [];
});

const currentVisibleItems = computed<LibraryFileRow[]>(() => {
  if (activeTab.value === 'downloaded') return visibleDownloadedItems.value;
  if (activeTab.value === 'local') return visibleLocalItems.value;
  if (activeTab.value === 'cached') return visibleCachedItems.value;
  return [];
});

const currentFilterQuery = computed({
  get: () => (currentFilterableTab.value ? libraryFilterQuery.value[currentFilterableTab.value] : ''),
  set: (value: string) => {
    if (!currentFilterableTab.value) return;
    libraryFilterQuery.value = {
      ...libraryFilterQuery.value,
      [currentFilterableTab.value]: value
    };
  }
});

const currentSortBy = computed<LibrarySortKey>(() =>
  currentFilterableTab.value ? librarySortBy.value[currentFilterableTab.value] : 'default'
);

const availableSortOptions = computed(() => getAvailableLibrarySortOptions(currentRawItems.value));
const effectiveSortBy = computed(() =>
  resolveEffectiveLibrarySort(currentSortBy.value, currentRawItems.value)
);
const isCurrentTabFiltered = computed(
  () => Boolean(currentFilterableTab.value) && currentFilterQuery.value.trim().length > 0
);
const showClearAllCacheButton = computed(() =>
  canClearAllAudioCache({
    isFiltered: isCurrentTabFiltered.value,
    audioCacheBytes: audioCacheBytes.value
  })
);

const setCurrentSort = (nextSort: LibrarySortKey) => {
  if (!currentFilterableTab.value) return;
  triggerHaptic('selection');
  librarySortBy.value = {
    ...librarySortBy.value,
    [currentFilterableTab.value]: nextSort
  };
};

const clearCurrentFilter = () => {
  if (!currentFilterableTab.value) return;
  triggerHaptic('light');
  libraryFilterQuery.value = {
    ...libraryFilterQuery.value,
    [currentFilterableTab.value]: ''
  };
};

const currentSelectableKeys = computed<string[]>(() =>
  currentVisibleItems.value.map((i) => i.key)
);

watch(currentSelectableKeys, (visibleKeys) => {
  if (selectedKeys.value.size === 0) return;
  const pruned = pruneSelectedKeys(selectedKeys.value, visibleKeys);
  if (pruned.size !== selectedKeys.value.size) {
    selectedKeys.value = pruned;
  }
});

const isAllSelected = computed(
  () =>
    currentSelectableKeys.value.length > 0 &&
    currentSelectableKeys.value.every((k) => selectedKeys.value.has(k))
);

const primaryActionLabel = computed(() => {
  if (activeTab.value === 'playlists') return '导入外部歌单';
  if (activeTab.value === 'downloaded' && visibleDownloadedItems.value.length > 0) return '播放全部';
  if (activeTab.value === 'local') {
    if (localItems.value.length === 0) return '导入本地';
    return visibleLocalItems.value.length > 0 ? '播放全部' : '';
  }
  if (activeTab.value === 'cached' && visibleCachedItems.value.length > 0) return '播放全部';
  if (activeTab.value === 'recent' && recentItems.value.length > 0) return '播放全部';
  return '';
});

const primaryActionIcon = computed(() => {
  if (activeTab.value === 'playlists') return 'ri-download-cloud-2-line';
  if (activeTab.value === 'local' && localItems.value.length === 0) return 'ri-folder-add-line';
  return 'ri-play-fill';
});

const goToUserAccount = () => {
  triggerHaptic('light');
  void router.push('/user');
};

const openCrossPlatformImport = () => {
  triggerHaptic('light');
  showCrossPlatformImportModal.value = true;
};

const switchTab = (tab: LibraryTab) => {
  triggerHaptic('selection');
  activeTab.value = tab;
  batchMode.value = false;
  selectedKeys.value = new Set();
  if (tab === 'playlists') {
    loadCustomPlaylists();
    void ensureCloudPlaylistsLoaded();
  }
};

const toggleBatchMode = () => {
  triggerHaptic('light');
  batchMode.value = !batchMode.value;
  selectedKeys.value = new Set();
};

const toggleSelect = (key: string) => {
  const next = new Set(selectedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  selectedKeys.value = next;
};

const toggleSelectAll = () => {
  if (isAllSelected.value) {
    selectedKeys.value = new Set();
  } else {
    selectedKeys.value = new Set(currentSelectableKeys.value);
  }
};

const handlePrimaryAction = async () => {
  triggerHaptic('medium');
  if (activeTab.value === 'playlists') {
    showCrossPlatformImportModal.value = true;
    return;
  }
  if (activeTab.value === 'local' && localItems.value.length === 0) {
    await handleImportOrScanLocal();
    return;
  }
  const songs: SongResult[] =
    activeTab.value === 'downloaded'
      ? visibleDownloadedItems.value.filter((i) => !i.isInvalid).map((i) => i.rawSong)
      : activeTab.value === 'local'
        ? visibleLocalItems.value.filter((i) => !i.isInvalid).map((i) => i.rawSong)
        : activeTab.value === 'cached'
          ? visibleCachedItems.value.map((i) => i.rawSong)
          : recentItems.value;
  if (songs.length === 0) {
    message.info('当前分类下没有可播放的曲目');
    return;
  }
  playerStore.setPlayList(songs);
  await playerStore.setPlay(songs[0]);
};

const playDownloadedItem = async (item: LibraryFileRow) => {
  if (item.isInvalid) {
    message.warning('该音频文件已失效或被移除，建议勾选删除记录');
    return;
  }
  const valid = visibleDownloadedItems.value.filter((i) => !i.isInvalid).map((i) => i.rawSong);
  if (valid.length === 0) return;
  playerStore.setPlayList(valid);
  await playerStore.setPlay(item.rawSong);
};

const playLocalItem = async (item: LibraryFileRow) => {
  if (item.isInvalid) {
    message.warning('该本地音频文件已失效或被移动');
    return;
  }
  const valid = visibleLocalItems.value.filter((i) => !i.isInvalid).map((i) => i.rawSong);
  if (valid.length === 0) return;
  playerStore.setPlayList(valid);
  await playerStore.setPlay(item.rawSong);
};

const playCachedItem = async (item: LibraryFileRow) => {
  const queue = visibleCachedItems.value.map((i) => i.rawSong);
  if (queue.length === 0) return;
  playerStore.setPlayList(queue);
  await playerStore.setPlay(item.rawSong);
};

const playRecentSong = async (song: SongResult) => {
  playerStore.setPlayList(recentItems.value);
  await playerStore.setPlay(song);
};

const openCustomPlaylist = (pl: CustomPlaylistEntry) => {
  triggerHaptic('light');
  navigateToMusicList(router, {
    id: pl.id,
    type: 'custom',
    name: pl.name,
    songList: pl.tracks || [],
    listInfo: {
      id: pl.id,
      name: pl.name,
      coverImgUrl: pl.tracks?.[0]?.picUrl || pl.tracks?.[0]?.al?.picUrl || '',
      description: '本地自建歌单'
    },
    canRemove: false
  });
};

const openCloudPlaylist = (item: any) => {
  triggerHaptic('light');
  navigateToMusicList(router, {
    id: item.id,
    type: 'playlist',
    name: item.name,
    listInfo: item,
    canRemove: item.creator?.userId === userStore.user?.userId
  });
};

const pickAndPlayBrowserLocalAudio = () => {
  if (typeof document === 'undefined') return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'audio/*,.mp3,.flac,.m4a,.aac,.wav,.ogg,.opus';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    const baseName = file.name.replace(/\.[^/.]+$/, '').trim() || file.name;
    const localSong = toSongResult({
      id: `local_blob_${Date.now()}`,
      filePath: file.name,
      title: baseName,
      artist: '本地导入音频',
      album: '本地文件',
      duration: 0,
      cover: null,
      lyrics: null,
      fileSize: file.size,
      modifiedTime: file.lastModified
    });
    localSong.source = 'local';
    localSong.playMusicUrl = blobUrl;
    playerStore.setPlayList([localSong]);
    await playerStore.setPlay(localSong);
    message.success(`正在播放本地音频：${baseName}`);
  };
  input.click();
};

const handleImportOrScanLocal = async () => {
  const ipc = getNativeIpc();
  if (!ipc) {
    pickAndPlayBrowserLocalAudio();
    return;
  }
  try {
    if (isAndroid()) {
      const picked = await ipc.invoke('select-local-music-source');
      if (picked && typeof picked === 'string') {
        localMusicStore.addFolder(picked);
        await localMusicStore.scanFolders();
        await offlineStore.refresh();
        message.success('本地音乐扫描完成');
      } else if (picked && typeof picked === 'object' && picked.folder) {
        localMusicStore.addFolder(String(picked.folder));
        await localMusicStore.scanFolders();
        await offlineStore.refresh();
        message.success('本地音乐导入并扫描完成');
      } else {
        localMusicStore.addFolder('__ANDROID_MEDIASTORE__');
        await localMusicStore.scanFolders();
        await offlineStore.refresh();
        message.success('本地音乐扫描完成');
      }
    } else {
      const result = await ipc.invoke('select-directory');
      if (result && !result.canceled && result.filePaths?.length > 0) {
        localMusicStore.addFolder(result.filePaths[0]);
        await localMusicStore.scanFolders();
        await offlineStore.refresh();
        message.success('本地音乐扫描完成');
      }
    }
  } catch (err: any) {
    message.error(`扫描本地音乐失败：${err?.message || '请稍后重试'}`);
  }
};

const handleClearAllAudioCache = () => {
  if (isCurrentTabFiltered.value) {
    message.info('请先清除筛选后再清空全部缓存');
    return;
  }
  dialog.warning({
    title: '清空音频缓存',
    content: '清理边听边缓存的临时文件，保留已下载音乐与「我喜欢的歌曲」。确定清空吗？',
    positiveText: '确认清空',
    negativeText: '取消',
    onPositiveClick: async () => {
      const ok = Boolean((window as any).AlgerAndroid?.clearAudioCache?.());
      trackSourcePreferenceStore.clear();
      refreshAudioCacheSize();
      await offlineStore.refresh();
      if (ok) message.success('已清空音频缓存');
      else message.error('缓存清理失败');
    }
  });
};

const confirmBatchDelete = () => {
  const tab = currentFilterableTab.value;
  if (!tab) return;
  const plan = resolveLibraryBatchDeletePlan({
    tab,
    visibleItems: currentVisibleItems.value,
    totalItems: currentRawItems.value,
    selectedKeys: selectedKeys.value,
    isFiltered: isCurrentTabFiltered.value
  });
  if (plan.mode === 'none') return;
  if (plan.mode === 'blocked-partial-cache') {
    message.warning('音频缓存暂仅支持全量清空，请先清除筛选并全选，或直接点击“一键清空缓存”');
    return;
  }

  const count = plan.targets.length;
  const key = `download.batch.${tab}`;
  dialog.warning({
    title: t(`${key}.title`, { count }),
    content: t(`${key}.message`),
    positiveText: t(`${key}.confirm`),
    positiveButtonProps: { type: tab === 'downloaded' ? 'error' : 'warning' },
    negativeText: t('download.delete.cancel'),
    onPositiveClick: async () => {
      if (tab === 'downloaded') {
        const ipc = getNativeIpc();
        let removed = 0;
        for (const item of plan.targets) {
          try {
            const deleted = await ipc?.invoke('delete-downloaded-music', item.filePath);
            if (deleted) removed++;
          } catch {
            // continue deleting remaining items
          }
        }
        await loadDownloadedFiles();
        await offlineStore.refresh();
        if (removed === count) message.success(`已删除 ${removed} 首下载文件，红心记录已保留`);
        else message.warning(`已删除 ${removed} 首，另有 ${count - removed} 首未能删除`);
      } else if (tab === 'local') {
        const idsToRemove = plan.targets.map((i) => String(i.id));
        const removed = await localMusicStore.removeEntries(idsToRemove);
        await offlineStore.refresh();
        message.success(`已从本地库移除 ${removed} 首条目，红心记录已保留`);
      } else if (plan.mode === 'clear-all-cache') {
        if (nativeCapabilities.supportsAudioCache) {
          (window as any).AlgerAndroid?.clearAudioCache?.();
        }
        trackSourcePreferenceStore.clear();
        refreshAudioCacheSize();
        await offlineStore.refresh();
        message.success('已清理音频缓存，红心记录已保留');
      }
      selectedKeys.value = new Set();
      batchMode.value = false;
    }
  });
};

watch(
  () => [route.query.tab, route.query.autoScan, route.query.ts],
  ([tab, autoScan], prev) => {
    const val = String(tab || '') as LibraryTab;
    if (isElectron && val === 'cached') {
      activeTab.value = 'downloaded';
    } else if (['favorite', 'downloaded', 'local', 'cached', 'recent', 'playlists'].includes(val)) {
      activeTab.value = val;
    }
    if (autoScan === '1' && prev && prev[2] !== route.query.ts) {
      activeTab.value = 'local';
      void handleImportOrScanLocal();
    }
  },
  { immediate: true }
);
watch(() => offlineStore.cachedIds, refreshAudioCacheSize);

const refreshLibraryData = async () => {
  offlineStore.ensureInitialized();
  refreshAudioCacheSize();
  loadCustomPlaylists();
  void refreshSelfHostedServerCount();
  await Promise.all([loadDownloadedFiles(), localMusicStore.loadFromCache()]);
  void verifyFileExistence(localMusicStore.musicList.map((e) => e.filePath).filter(Boolean));
  if (activeTab.value === 'playlists') {
    void ensureCloudPlaylistsLoaded();
  }
};

onMounted(async () => {
  await refreshLibraryData();
  if (!route.query.tab && offlineStore.isOffline) {
    if (downloadedItems.value.length === 0 && localItems.value.length > 0) {
      activeTab.value = 'local';
    } else {
      activeTab.value = 'downloaded';
    }
  }
  if (route.query.autoScan === '1') {
    activeTab.value = 'local';
    await handleImportOrScanLocal();
  }
});

onActivated(() => {
  void refreshLibraryData();
});
</script>

<style lang="scss" scoped>
.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.recent-track-row.is-offline-unavailable {
  opacity: 0.46;

  img {
    filter: grayscale(0.35);
  }
}
</style>
