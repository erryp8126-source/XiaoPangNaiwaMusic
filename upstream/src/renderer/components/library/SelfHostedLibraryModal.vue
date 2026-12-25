<template>
  <n-modal
    v-model:show="visible"
    :z-index="12000"
    preset="card"
    title="个人自托管曲库"
    style="width: min(640px, 95vw); max-height: 88vh; display: flex; flex-direction: column; overflow: hidden"
    :content-style="{
      padding: '10px 14px 14px',
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 auto',
      minHeight: 0,
      overflow: 'hidden'
    }"
  >
    <div class="flex flex-col gap-3 flex-1 min-h-0 overflow-hidden">
      <!-- 顶部视图切换 -->
      <div class="flex items-center justify-between gap-2 flex-wrap flex-shrink-0">
        <div class="inline-flex items-center p-1 rounded-full bg-slate-100 dark:bg-[#1C1C22]">
          <button
            type="button"
            class="px-3.5 py-1.5 rounded-full text-xs font-bold transition-all"
            :class="
              activeTab === 'browse'
                ? 'bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404]'
                : 'text-slate-600 dark:text-[#A1A1AA]'
            "
            @click="activeTab = 'browse'"
          >
            浏览曲库
          </button>
          <button
            type="button"
            class="px-3.5 py-1.5 rounded-full text-xs font-bold transition-all"
            :class="
              activeTab === 'servers'
                ? 'bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404]'
                : 'text-slate-600 dark:text-[#A1A1AA]'
            "
            @click="activeTab = 'servers'"
          >
            服务器管理 ({{ servers.length }}/4)
          </button>
        </div>

        <button
          v-if="activeTab === 'browse' && activeServer"
          type="button"
          class="px-3 py-1.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1C1C22] dark:text-zinc-200 transition-colors"
          :disabled="browsing"
          @click="refreshBrowse"
        >
          <i class="ri-refresh-line mr-1" :class="{ 'animate-spin': browsing }"></i>
          刷新
        </button>
      </div>

      <!-- ==================== 浏览曲库 ==================== -->
      <div v-if="activeTab === 'browse'" class="flex flex-col gap-3 flex-1 min-h-0 overflow-hidden">
        <!-- 错误提示（含加载服务器失败与认证/连接异常，始终置于空态之前可见） -->
        <div
          v-if="browseError"
          class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs bg-rose-500/10 text-rose-600 dark:text-rose-300 border border-rose-500/20"
        >
          <span class="min-w-0 flex-1 leading-snug">{{ browseError }}</span>
          <button
            v-if="activeServer"
            type="button"
            class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-500 text-white whitespace-nowrap flex-shrink-0 active:scale-95 transition-all"
            @click="jumpToEditActiveServer"
          >
            {{ browseAuthError ? '去更新密码' : '编辑配置' }}
          </button>
        </div>

        <!-- 无服务器空态 -->
        <div
          v-if="!loadingServers && servers.length === 0"
          class="rounded-2xl p-6 text-center bg-slate-50 dark:bg-[#16161B] border border-slate-200/70 dark:border-white/[0.08] space-y-2.5"
        >
          <div class="w-12 h-12 mx-auto rounded-2xl bg-sky-500/12 text-sky-500 flex items-center justify-center">
            <i class="ri-hard-drive-2-line text-2xl"></i>
          </div>
          <div class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA]">
            尚未添加个人音乐服务器
          </div>
          <div class="text-xs text-slate-500 dark:text-[#A1A1AA] leading-relaxed">
            支持 Navidrome / OpenSubsonic 与 WebDAV（Alist / 群晖 / 飞牛 / Nextcloud / 坚果云），直连手机回环播放。
          </div>
          <button
            type="button"
            class="px-4 py-2 rounded-full text-xs font-bold text-white bg-sky-500 hover:bg-sky-600 active:scale-95 transition-all"
            @click="openAddServerForm"
          >
            立即添加服务器
          </button>
        </div>

        <template v-else>
          <!-- 服务器选择条 -->
          <div class="flex items-center gap-1.5 flex-wrap">
            <button
              v-for="srv in servers"
              :key="srv.id"
              type="button"
              class="px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 transition-all border"
              :class="
                selectedServerId === srv.id
                  ? 'bg-sky-500/15 border-sky-400/60 text-sky-700 dark:text-sky-300'
                  : 'bg-white dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
              "
              @click="selectServer(srv.id)"
            >
              <i :class="srv.type === 'subsonic' ? 'ri-disc-line' : 'ri-folder-music-line'"></i>
              <span class="max-w-[130px] truncate">{{ srv.name }}</span>
              <span class="text-[10px] opacity-70 uppercase">
                {{ srv.type === 'subsonic' ? 'Navidrome' : 'WebDAV' }}
              </span>
            </button>
          </div>

          <!-- 搜索 / 路径导航栏 -->
          <div v-if="activeServer" class="space-y-2">
            <div class="flex items-center gap-2">
              <div class="relative flex-1 min-w-0">
                <i class="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none"></i>
                <input
                  v-model="searchQuery"
                  type="search"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="
                    activeServer.type === 'subsonic'
                      ? '搜索 Navidrome 歌曲、歌手或专辑（回车搜索）'
                      : '筛选当前目录曲名或歌手'
                  "
                  class="w-full h-9 pl-8 pr-8 rounded-full text-xs bg-slate-100/90 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                  @input="scheduleDebouncedSearch"
                  @keyup.enter="handleSearchSubmit"
                />
                <button
                  v-if="searchQuery"
                  type="button"
                  class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-white"
                  @click="clearSearch"
                >
                  <i class="ri-close-line text-sm"></i>
                </button>
              </div>
              <button
                v-if="activeServer.type === 'subsonic'"
                type="button"
                class="px-3.5 h-9 rounded-full text-xs font-bold bg-slate-900 text-white dark:bg-[#FFC533] dark:text-[#1E1404] whitespace-nowrap active:scale-95 transition-all"
                :disabled="browsing"
                @click="handleSearchSubmit"
              >
                搜索
              </button>
            </div>

            <!-- Navidrome 视图切换与歌单快捷条 -->
            <div v-if="activeServer.type === 'subsonic'" class="space-y-1.5">
              <div class="flex items-center gap-1.5 flex-wrap">
                <button
                  v-for="v in subsonicViewTabs"
                  :key="v.id"
                  type="button"
                  class="px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors"
                  :class="
                    !selectedPlaylistId && !selectedAlbumId && !selectedArtistId && subsonicView === v.id
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#FFC533] dark:text-[#1E1404] dark:border-[#FFC533]'
                      : 'bg-white dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
                  "
                  @click="selectSubsonicView(v.id)"
                >
                  {{ v.label }}
                </button>
                <button
                  v-for="pl in browseState.playlists"
                  :key="pl.id"
                  type="button"
                  class="px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors max-w-[180px] truncate"
                  :class="
                    selectedPlaylistId === pl.id
                      ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#FFC533] dark:text-[#1E1404] dark:border-[#FFC533]'
                      : 'bg-white dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
                  "
                  @click="selectSubsonicPlaylist(pl.id)"
                >
                  {{ pl.name }} ({{ pl.songCount }})
                </button>
              </div>

              <!-- 专辑 / 歌手下钻返回条 -->
              <div
                v-if="selectedAlbumId || selectedArtistId"
                class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-[#16161B] border border-slate-200/70 dark:border-white/[0.08] text-xs"
              >
                <div class="flex items-center gap-1.5 min-w-0">
                  <i
                    :class="selectedAlbumId ? 'ri-album-line text-sky-500' : 'ri-user-voice-line text-indigo-500'"
                    class="flex-shrink-0"
                  ></i>
                  <span class="font-bold text-slate-800 dark:text-[#FAFAFA] truncate">
                    {{ selectedAlbumId ? selectedAlbumName || '专辑详情' : selectedArtistName || '歌手专辑' }}
                  </span>
                </div>
                <button
                  type="button"
                  class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white dark:bg-[#1C1C22] text-slate-700 dark:text-zinc-200 border border-slate-200/80 dark:border-white/[0.08] whitespace-nowrap flex-shrink-0"
                  @click="navigateSubsonicBack"
                >
                  <i class="ri-arrow-left-line mr-0.5"></i>
                  返回
                </button>
              </div>
            </div>

            <!-- WebDAV 目录路径面包屑 -->
            <div
              v-if="activeServer.type === 'webdav'"
              class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-[#16161B] border border-slate-200/70 dark:border-white/[0.08] text-xs"
            >
              <div class="flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar">
                <i class="ri-folder-open-line text-amber-500 flex-shrink-0"></i>
                <template v-for="(crumb, idx) in webDavBreadcrumbs" :key="crumb.path">
                  <span v-if="idx > 0" class="text-slate-400 select-none">/</span>
                  <button
                    type="button"
                    class="px-1.5 py-0.5 rounded text-[11px] whitespace-nowrap transition-colors"
                    :class="
                      idx === webDavBreadcrumbs.length - 1
                        ? 'font-bold text-slate-800 dark:text-[#FAFAFA]'
                        : 'text-slate-500 dark:text-[#A1A1AA] hover:text-sky-600 dark:hover:text-sky-400'
                    "
                    :disabled="browsing || idx === webDavBreadcrumbs.length - 1"
                    @click="navigateWebDavPath(crumb.path)"
                  >
                    {{ crumb.label }}
                  </button>
                </template>
              </div>
              <button
                v-if="browseState.parentPath"
                type="button"
                class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-white dark:bg-[#1C1C22] text-slate-700 dark:text-zinc-200 border border-slate-200/80 dark:border-white/[0.08] whitespace-nowrap flex-shrink-0"
                :disabled="browsing"
                @click="navigateWebDavPath(browseState.parentPath)"
              >
                <i class="ri-arrow-up-line mr-0.5"></i>
                上级
              </button>
            </div>

            <!-- 操作栏：播放全部 + 导入自定义歌单 -->
            <div
              v-if="browseState.tracks.length > 0"
              class="flex items-center justify-between gap-2 flex-wrap pt-0.5"
            >
              <span class="text-xs text-slate-500 dark:text-[#A1A1AA]">
                共 {{ browseState.tracks.length }} 首可播音频
              </span>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="px-3 py-1.5 rounded-full text-xs font-bold text-white bg-sky-500 hover:bg-sky-600 active:scale-95 transition-all inline-flex items-center gap-1"
                  @click="playTrackAt(0)"
                >
                  <i class="ri-play-fill"></i>
                  播放全部
                </button>
                <button
                  type="button"
                  class="px-3 py-1.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1C1C22] dark:text-zinc-200 active:scale-95 transition-all inline-flex items-center gap-1"
                  @click="importCurrentTracksAsPlaylist"
                >
                  <i class="ri-play-list-add-line"></i>
                  存为歌单
                </button>
              </div>
            </div>
          </div>

          <!-- 内容滚动列表 -->
          <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain pr-1 selfhosted-scroll-area">
            <div v-if="browsing" class="py-10 text-center text-xs text-slate-400">
              <i class="ri-loader-4-line text-xl animate-spin inline-block mb-1"></i>
              <div>正在读取曲库...</div>
            </div>

            <div v-else class="space-y-1.5 pr-1">
              <!-- WebDAV 子目录 -->
              <div
                v-for="folder in browseState.folders"
                :key="folder.path"
                class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-slate-50/90 dark:bg-[#16161B] hover:bg-slate-100 dark:hover:bg-[#1F1F26] border border-slate-200/60 dark:border-white/[0.06] cursor-pointer transition-colors"
                @click="navigateWebDavPath(folder.path)"
              >
                <i class="ri-folder-3-fill text-lg text-amber-500 flex-shrink-0"></i>
                <span class="flex-1 min-w-0 text-xs font-semibold text-slate-800 dark:text-[#FAFAFA] truncate">
                  {{ folder.name }}
                </span>
                <i class="ri-arrow-right-s-line text-slate-400"></i>
              </div>

              <!-- Navidrome 歌手列表 -->
              <div
                v-for="artist in browseState.artists"
                :key="`artist-${artist.id}`"
                class="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-white dark:bg-[#16161B] hover:bg-slate-50 dark:hover:bg-[#1F1F26] border border-slate-200/70 dark:border-white/[0.06] cursor-pointer transition-colors"
                @click="openSubsonicArtist(artist)"
              >
                <div class="w-9 h-9 rounded-full bg-indigo-500/12 text-indigo-500 flex items-center justify-center flex-shrink-0">
                  <i class="ri-user-voice-line text-base"></i>
                </div>
                <div class="flex-1 min-w-0">
                  <div class="text-xs font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                    {{ artist.name }}
                  </div>
                  <div class="text-[11px] text-slate-500 dark:text-[#A1A1AA]">
                    {{ artist.albumCount }} 张专辑
                  </div>
                </div>
                <i class="ri-arrow-right-s-line text-slate-400"></i>
              </div>

              <!-- Navidrome 专辑列表 -->
              <div
                v-for="alb in browseState.albums"
                :key="`album-${alb.id}`"
                class="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-white dark:bg-[#16161B] hover:bg-slate-50 dark:hover:bg-[#1F1F26] border border-slate-200/70 dark:border-white/[0.06] cursor-pointer transition-colors"
                @click="openSubsonicAlbum(alb)"
              >
                <div class="w-10 h-10 rounded-lg overflow-hidden bg-slate-100 dark:bg-[#23232B] flex items-center justify-center flex-shrink-0">
                  <img
                    v-if="coverUrlById(alb.coverId) && !failedCovers.has(`alb_${alb.id}`)"
                    :src="coverUrlById(alb.coverId)"
                    alt=""
                    class="w-full h-full object-cover"
                    @error="failedCovers.add(`alb_${alb.id}`)"
                  />
                  <i v-else class="ri-album-line text-base text-sky-500"></i>
                </div>
                <div class="flex-1 min-w-0">
                  <div class="text-xs font-bold text-slate-900 dark:text-[#FAFAFA] truncate">
                    {{ alb.name }}
                  </div>
                  <div class="text-[11px] text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                    {{ alb.artist }} · {{ alb.songCount }} 首
                    <template v-if="alb.year && alb.year > 0"> · {{ alb.year }}</template>
                  </div>
                </div>
                <i class="ri-arrow-right-s-line text-slate-400"></i>
              </div>

              <!-- 音频曲目 -->
              <div
                v-for="(track, idx) in browseState.tracks"
                :key="track.itemId"
                class="flex items-center gap-2.5 px-3 py-2 rounded-xl border cursor-pointer transition-colors"
                :class="
                  isCurrentTrack(track)
                    ? 'bg-sky-500/10 border-sky-400/50 dark:bg-sky-500/15 dark:border-sky-400/40'
                    : 'bg-white dark:bg-[#16161B] hover:bg-slate-50 dark:hover:bg-[#1F1F26] border-slate-200/70 dark:border-white/[0.06]'
                "
                @click="playTrackAt(idx)"
              >
                <div class="w-10 h-10 rounded-lg overflow-hidden bg-slate-100 dark:bg-[#23232B] flex items-center justify-center flex-shrink-0 relative">
                  <img
                    v-if="trackCoverUrl(track) && !failedCovers.has(track.itemId)"
                    :src="trackCoverUrl(track)"
                    alt=""
                    class="w-full h-full object-cover"
                    @error="failedCovers.add(track.itemId)"
                  />
                  <i
                    v-else
                    :class="isCurrentTrack(track) ? 'ri-rhythm-line text-sky-500' : 'ri-music-2-line text-sky-500'"
                    class="text-base"
                  ></i>
                </div>
                <div class="flex-1 min-w-0">
                  <div
                    class="text-xs font-bold truncate flex items-center gap-1"
                    :class="isCurrentTrack(track) ? 'text-sky-600 dark:text-sky-300' : 'text-slate-900 dark:text-[#FAFAFA]'"
                  >
                    <i v-if="isCurrentTrack(track)" class="ri-volume-up-line text-xs flex-shrink-0"></i>
                    <span class="truncate">{{ track.title }}</span>
                  </div>
                  <div class="text-[11px] text-slate-500 dark:text-[#A1A1AA] truncate mt-0.5">
                    {{ track.artist || (activeServer?.type === 'subsonic' ? 'Navidrome' : 'WebDAV') }}
                    <template v-if="track.album"> · {{ track.album }}</template>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                  <span
                    v-if="track.suffix || track.bitRateKbps > 0"
                    class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-sky-500/12 text-sky-600 dark:text-sky-300"
                  >
                    {{ track.suffix === 'flac' ? 'FLAC' : track.bitRateKbps > 0 ? `${track.bitRateKbps}k` : track.suffix }}
                  </span>
                  <span
                    v-if="track.durationMs > 0"
                    class="text-[11px] text-slate-400 tabular-nums"
                  >
                    {{ formatDuration(track.durationMs) }}
                  </span>
                  <button
                    type="button"
                    title="下一首播放"
                    aria-label="加入下一首播放"
                    class="w-7 h-7 rounded-full flex items-center justify-center text-slate-500 hover:text-sky-600 hover:bg-sky-500/10 dark:text-[#A1A1AA] dark:hover:text-sky-300 transition-colors"
                    @click.stop="enqueueNextTrack(track)"
                  >
                    <i class="ri-play-list-2-line text-sm"></i>
                  </button>
                  <button
                    type="button"
                    :title="isTrackDownloaded(track) ? '已离线下载' : '离线下载到手机'"
                    :aria-label="isTrackDownloaded(track) ? '已离线下载' : '离线下载到手机'"
                    class="w-7 h-7 rounded-full flex items-center justify-center transition-colors"
                    :class="
                      isTrackDownloaded(track)
                        ? 'text-emerald-500'
                        : 'text-slate-500 hover:text-sky-600 hover:bg-sky-500/10 dark:text-[#A1A1AA] dark:hover:text-sky-300'
                    "
                    :disabled="isTrackDownloading(track)"
                    @click.stop="downloadTrackOffline(track)"
                  >
                    <i v-if="isTrackDownloading(track)" class="ri-loader-4-line text-sm animate-spin text-sky-500"></i>
                    <i v-else-if="isTrackDownloaded(track)" class="ri-checkbox-circle-fill text-sm"></i>
                    <i v-else class="ri-download-line text-sm"></i>
                  </button>
                </div>
              </div>

              <div
                v-if="
                  !browseError &&
                  browseState.folders.length === 0 &&
                  browseState.albums.length === 0 &&
                  browseState.artists.length === 0 &&
                  browseState.tracks.length === 0
                "
                class="py-8 text-center text-xs text-slate-400"
              >
                当前目录或搜索条件下没有内容
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- ==================== 服务器管理 ==================== -->
      <div v-else class="flex-1 min-h-0 overflow-y-auto overscroll-contain pr-1 selfhosted-scroll-area">
        <div class="space-y-3 pb-2">
          <!-- 已保存服务器列表 -->
            <div v-if="servers.length > 0" class="space-y-2">
              <div
                v-for="srv in servers"
                :key="srv.id"
                class="p-3 rounded-2xl bg-slate-50/90 dark:bg-[#16161B] border border-slate-200/70 dark:border-white/[0.08] space-y-2"
              >
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-xs font-extrabold text-slate-900 dark:text-[#FAFAFA]">
                        {{ srv.name }}
                      </span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-500/15 text-sky-700 dark:text-sky-300">
                        {{ srv.type === 'subsonic' ? 'Navidrome' : 'WebDAV' }}
                      </span>
                      <span
                        v-if="srv.allowLanHttp"
                        class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      >
                        局域网 HTTP
                      </span>
                      <span
                        v-if="srv.hasSecret"
                        class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      >
                        Keystore 已存密
                      </span>
                    </div>
                    <div class="text-[11px] font-mono text-slate-500 dark:text-[#A1A1AA] truncate mt-1">
                      {{ srv.baseUrl }}
                      <template v-if="srv.type === 'webdav' && srv.rootPath !== '/'">
                        ({{ srv.rootPath }})
                      </template>
                    </div>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-sky-500 text-white"
                    @click="openServerBrowse(srv.id)"
                  >
                    浏览
                  </button>
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-white dark:bg-[#1C1C22] text-slate-700 dark:text-zinc-200 border border-slate-200/80 dark:border-white/[0.08]"
                    :disabled="testingId === srv.id"
                    @click="testSavedServer(srv)"
                  >
                    {{ testingId === srv.id ? '测试中...' : '测试连接' }}
                  </button>
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-white dark:bg-[#1C1C22] text-slate-700 dark:text-zinc-200 border border-slate-200/80 dark:border-white/[0.08]"
                    @click="editServer(srv)"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-rose-500/10 text-rose-600 dark:text-rose-300"
                    @click="removeServer(srv)"
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>

            <!-- 新增 / 编辑服务器表单 -->
            <div class="p-3.5 rounded-2xl bg-white dark:bg-[#16161B] border border-slate-200/80 dark:border-white/[0.08] space-y-2.5">
              <div class="flex items-center justify-between">
                <div class="text-xs font-extrabold text-slate-900 dark:text-[#FAFAFA]">
                  {{ editingServerId ? '编辑曲库服务器' : '添加自托管曲库服务器' }}
                </div>
                <button
                  v-if="editingServerId"
                  type="button"
                  class="text-[11px] text-sky-600 dark:text-sky-400 font-semibold"
                  @click="resetForm"
                >
                  取消编辑
                </button>
              </div>

              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  class="py-2 px-3 rounded-xl text-xs font-bold border transition-all text-left"
                  :class="
                    form.type === 'subsonic'
                      ? 'bg-sky-500/12 border-sky-400 text-sky-700 dark:text-sky-300'
                      : 'bg-slate-50 dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
                  "
                  @click="form.type = 'subsonic'"
                >
                  <div>Navidrome</div>
                  <div class="text-[10px] font-normal opacity-75">OpenSubsonic API</div>
                </button>
                <button
                  type="button"
                  class="py-2 px-3 rounded-xl text-xs font-bold border transition-all text-left"
                  :class="
                    form.type === 'webdav'
                      ? 'bg-sky-500/12 border-sky-400 text-sky-700 dark:text-sky-300'
                      : 'bg-slate-50 dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
                  "
                  @click="form.type = 'webdav'"
                >
                  <div>WebDAV</div>
                  <div class="text-[10px] font-normal opacity-75">Alist / NAS / 坚果云</div>
                </button>
              </div>

              <div class="space-y-2">
                <input
                  v-model="form.name"
                  type="text"
                  maxlength="40"
                  placeholder="显示名称（选填，例如：家里 NAS）"
                  class="w-full h-9 px-3 rounded-xl text-xs bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                />
                <input
                  v-model="form.baseUrl"
                  type="url"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="
                    form.type === 'subsonic'
                      ? '服务器地址，如 https://music.example.com 或 http://192.168.1.10:4533'
                      : 'WebDAV 地址，如 https://nas.example.com/dav 或 http://192.168.1.10:5244/dav'
                  "
                  class="w-full h-9 px-3 rounded-xl text-xs font-mono bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                />
                <div
                  v-if="needsLanHttpHint"
                  class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl text-[11px] bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-400/30"
                >
                  <span>检测到局域网内网地址，需开启内网访问开关</span>
                  <button
                    type="button"
                    class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500 text-white whitespace-nowrap active:scale-95 transition-all"
                    @click="form.allowLanHttp = true"
                  >
                    一键开启
                  </button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    v-model="form.username"
                    type="text"
                    name="sh_account"
                    autocomplete="off"
                    :placeholder="form.type === 'subsonic' ? '用户名（必填）' : '用户名（匿名可留空）'"
                    class="w-full h-9 px-3 rounded-xl text-xs bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                  />
                  <div class="relative">
                    <input
                      v-model="form.password"
                      type="text"
                      name="sh_secret"
                      autocomplete="off"
                      autocapitalize="off"
                      autocorrect="off"
                      spellcheck="false"
                      :placeholder="
                        editingServerId && form.hasSecret
                          ? '已存密，留空保持不变'
                          : form.type === 'subsonic'
                            ? '密码或 API 口令（必填）'
                            : '密码 / 应用专用密码'
                      "
                      class="w-full h-9 pl-3 pr-9 rounded-xl text-xs bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                      :class="{ 'sh-secret-masked': !showPassword }"
                    />
                    <button
                      type="button"
                      tabindex="-1"
                      :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                      class="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200"
                      @click="showPassword = !showPassword"
                    >
                      <i :class="showPassword ? 'ri-eye-off-line' : 'ri-eye-line'" class="text-sm"></i>
                    </button>
                  </div>
                </div>
                <input
                  v-if="form.type === 'webdav'"
                  v-model="form.rootPath"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="音乐起始目录（选填，默认 /，例如 /music）"
                  class="w-full h-9 px-3 rounded-xl text-xs font-mono bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                />
                <div class="flex items-center justify-between gap-2 px-1 py-1">
                  <div class="text-[11px] text-slate-600 dark:text-[#A1A1AA]">
                    <div class="font-semibold text-slate-800 dark:text-zinc-200">
                      允许局域网 HTTP / 内网访问
                    </div>
                    <div class="text-[10px] opacity-80">
                      公网强制 HTTPS；开启后允许 10.x / 172.16-31.x / 192.168.x 内网地址（始终阻止本机回环与元数据地址）
                    </div>
                  </div>
                  <n-switch v-model:value="form.allowLanHttp" size="small" />
                </div>
              </div>

              <div
                v-if="formFeedback"
                class="px-3 py-2 rounded-xl text-xs border"
                :class="
                  formFeedbackOk
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20'
                    : 'bg-rose-500/10 text-rose-600 dark:text-rose-300 border-rose-500/20'
                "
              >
                {{ formFeedback }}
              </div>

              <div class="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  class="px-3.5 py-2 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-[#1C1C22] dark:text-zinc-200 active:scale-95 transition-all"
                  :disabled="testingForm || savingForm"
                  @click="handleTestForm"
                >
                  {{ testingForm ? '测试中...' : '测试连接' }}
                </button>
                <button
                  type="button"
                  class="px-4 py-2 rounded-full text-xs font-bold text-white bg-sky-500 hover:bg-sky-600 active:scale-95 transition-all"
                  :disabled="savingForm || testingForm"
                  @click="handleSaveForm"
                >
                  {{ savingForm ? '保存中...' : editingServerId ? '更新服务器' : '保存服务器' }}
                </button>
              </div>

              <div class="text-[11px] text-slate-400 dark:text-[#71717A] flex items-center gap-1.5 pt-0.5">
                <i class="ri-shield-keyhole-line text-emerald-500"></i>
                <span>密码仅使用 Android Keystore 加密存储，绝不写入明文缓存或播放链接。</span>
              </div>
            </div>
        </div>
      </div>
    </div>
  </n-modal>
</template>

<script setup lang="ts">
import { useMessage } from 'naive-ui';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';

import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlayerStore } from '@/store/modules/player';
import { getNativeIpc, offAndroidEvent, onAndroidEvent } from '@/utils/androidBridge';
import { safeSetStorageString } from '@/utils/storageQuota';
import { syncTombstoneStore } from '@/utils/syncTombstones';
import {
  browseSelfHostedLibrary,
  buildSelfHostedCoverUrl,
  buildSelfHostedDownloadPayload,
  buildWebDavBreadcrumbs,
  deleteSelfHostedServer,
  detectLanHttpHint,
  getLocalSelfHostedEndpoint,
  listSelfHostedServers,
  saveSelfHostedServer,
  stableSelfHostedTrackHash,
  stripSelfHostedSessionTokensForStorage,
  testSelfHostedServer,
  toSelfHostedSongResult,
  validateSelfHostedServerForm,
  type SelfHostedAlbumItem,
  type SelfHostedArtistItem,
  type SelfHostedBrowseResponse,
  type SelfHostedServerFormInput,
  type SelfHostedServerSummary,
  type SelfHostedSubsonicView,
  type SelfHostedTrackItem
} from '@/utils/selfHostedLibrary';

const CUSTOM_PLAYLISTS_STORAGE_KEY = 'xiaopang_custom_playlists_v1';

const props = defineProps<{
  show: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void;
  (e: 'playlist-imported'): void;
  (e: 'servers-changed', count: number): void;
  (e: 'track-downloaded'): void;
}>();

const message = useMessage();
const playerStore = usePlayerStore();
const offlineStore = useOfflineAvailabilityStore();

const subsonicViewTabs: Array<{ id: SelfHostedSubsonicView; label: string }> = [
  { id: 'random', label: '随机推荐' },
  { id: 'newest', label: '最近添加' },
  { id: 'albums', label: '专辑' },
  { id: 'artists', label: '歌手' }
];

const visible = computed({
  get: () => props.show,
  set: (v: boolean) => emit('update:show', v)
});

const activeTab = ref<'browse' | 'servers'>('browse');
const servers = ref<SelfHostedServerSummary[]>([]);
const loadingServers = ref(false);
const selectedServerId = ref('');
const searchQuery = ref('');
const subsonicView = ref<SelfHostedSubsonicView>('random');
const selectedPlaylistId = ref('');
const selectedAlbumId = ref('');
const selectedAlbumName = ref('');
const selectedArtistId = ref('');
const selectedArtistName = ref('');
const currentWebDavPath = ref('');
const browsing = ref(false);
const browseError = ref('');
const browseAuthError = ref(false);
const failedCovers = reactive(new Set<string>());
const downloadingIds = reactive(new Set<string>());
const downloadingFilenameById = new Map<string, string>();
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let activeLoadServersReqId = 0;
let activeBrowseReqId = 0;
let browseAbortController: AbortController | null = null;

const browseState = ref<SelfHostedBrowseResponse>({
  code: 200,
  serverId: '',
  serverType: 'subsonic',
  currentPath: '/',
  parentPath: null,
  folders: [],
  playlists: [],
  albums: [],
  artists: [],
  tracks: []
});

const editingServerId = ref('');
const showPassword = ref(false);
const testingForm = ref(false);
const savingForm = ref(false);
const testingId = ref('');
const formFeedback = ref('');
const formFeedbackOk = ref(false);

const form = reactive<SelfHostedServerFormInput>({
  name: '',
  type: 'subsonic',
  baseUrl: '',
  username: '',
  password: '',
  rootPath: '/',
  allowLanHttp: false,
  hasSecret: false
});

const activeServer = computed(
  () => servers.value.find((s) => s.id === selectedServerId.value) || null
);

const needsLanHttpHint = computed(() => detectLanHttpHint(form.baseUrl, form.allowLanHttp));

const webDavBreadcrumbs = computed(() => {
  const srv = activeServer.value;
  if (!srv || srv.type !== 'webdav') return [];
  return buildWebDavBreadcrumbs(browseState.value.currentPath || srv.rootPath, srv.rootPath);
});

const trackSongId = (track: SelfHostedTrackItem): string => {
  const srv = activeServer.value;
  if (!srv) return '';
  return `sh_${srv.id}_${stableSelfHostedTrackHash(track.itemId)}`;
};

const isCurrentTrack = (track: SelfHostedTrackItem): boolean => {
  const srv = activeServer.value;
  const cur = playerStore.playMusic;
  if (!srv || !cur) return false;
  if (cur.selfHostedTrack?.serverId === srv.id && cur.selfHostedTrack?.itemId === track.itemId) {
    return true;
  }
  return String(cur.id || '') === trackSongId(track);
};

const isTrackDownloaded = (track: SelfHostedTrackItem): boolean => {
  const id = trackSongId(track);
  return Boolean(id && offlineStore.downloadedIds.has(id));
};

const isTrackDownloading = (track: SelfHostedTrackItem): boolean => {
  const id = trackSongId(track);
  return Boolean(id && downloadingIds.has(id));
};

const downloadTrackOffline = async (track: SelfHostedTrackItem) => {
  const srv = activeServer.value;
  if (!srv) return;
  const songId = trackSongId(track);
  if (offlineStore.downloadedIds.has(songId)) {
    message.info('该曲目已离线下载，可在「我的音乐 → 已下载」中离线播放');
    return;
  }
  if (downloadingIds.has(songId)) return;
  const payload = buildSelfHostedDownloadPayload(srv, track);
  const ipc = getNativeIpc();
  if (!payload || !ipc) {
    message.error('当前环境不支持离线下载');
    return;
  }
  downloadingIds.add(songId);
  downloadingFilenameById.set(songId, payload.filename);
  try {
    const res = await ipc.invoke('download-selfhosted-music', payload);
    if (res?.queued !== true) {
      downloadingIds.delete(songId);
      downloadingFilenameById.delete(songId);
      message.error('未能启动离线下载任务');
    } else {
      message.info(`开始离线下载：${track.title}`);
    }
  } catch (err: any) {
    downloadingIds.delete(songId);
    downloadingFilenameById.delete(songId);
    message.error(err?.message || '离线下载失败');
  }
};

const onNativeDownloadComplete = (_: unknown, payload: any) => {
  let songId = String(payload?.songInfo?.id || '').trim();
  if (!songId || !downloadingIds.has(songId)) {
    const rawFile = String(payload?.filename || '').trim();
    if (rawFile) {
      const normalizedFile = rawFile.replace(/\.[^.]+$/, '');
      for (const [candidateId, expectedName] of downloadingFilenameById.entries()) {
        if (rawFile === expectedName || normalizedFile === expectedName) {
          songId = candidateId;
          break;
        }
      }
    }
  }
  if (!songId || !downloadingIds.has(songId)) return;
  downloadingIds.delete(songId);
  downloadingFilenameById.delete(songId);
  if (payload?.success) {
    offlineStore.markDownloaded(songId);
    emit('track-downloaded');
    message.success(`离线下载完成：${payload?.songInfo?.name || payload?.filename || '音频'}`);
  } else {
    message.error(`离线下载失败：${payload?.error || '请检查网络连接'}`);
  }
};

const abortActiveBrowse = () => {
  if (browseAbortController) {
    try {
      browseAbortController.abort();
    } catch {
      // ignore
    }
    browseAbortController = null;
  }
};

onMounted(() => {
  offlineStore.ensureInitialized();
  onAndroidEvent('music-download-complete', onNativeDownloadComplete);
});

onBeforeUnmount(() => {
  cancelSearchDebounce();
  abortActiveBrowse();
  downloadingIds.clear();
  downloadingFilenameById.clear();
  offAndroidEvent('music-download-complete', onNativeDownloadComplete);
});

const jumpToEditActiveServer = () => {
  if (!activeServer.value) {
    activeTab.value = 'servers';
    return;
  }
  editServer(activeServer.value);
  activeTab.value = 'servers';
};

const enqueueNextTrack = (track: SelfHostedTrackItem) => {
  const srv = activeServer.value;
  if (!srv) return;
  const song = toSelfHostedSongResult(srv, track);
  playerStore.addToNextPlay(song);
  message.success(`已添加到下一首播放：${song.name}`);
};

const resetForm = () => {
  editingServerId.value = '';
  showPassword.value = false;
  form.name = '';
  form.type = 'subsonic';
  form.baseUrl = '';
  form.username = '';
  form.password = '';
  form.rootPath = '/';
  form.allowLanHttp = false;
  form.hasSecret = false;
  formFeedback.value = '';
  formFeedbackOk.value = false;
};

const openAddServerForm = () => {
  resetForm();
  activeTab.value = 'servers';
};

const editServer = (srv: SelfHostedServerSummary) => {
  editingServerId.value = srv.id;
  showPassword.value = false;
  form.name = srv.name;
  form.type = srv.type;
  form.baseUrl = srv.baseUrl;
  form.username = srv.username;
  form.password = '';
  form.rootPath = srv.rootPath || '/';
  form.allowLanHttp = Boolean(srv.allowLanHttp);
  form.hasSecret = Boolean(srv.hasSecret);
  formFeedback.value = '';
  formFeedbackOk.value = false;
};

const formatDuration = (ms: number): string => {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
};

const coverUrlById = (coverId?: string): string => {
  if (!coverId || !activeServer.value) return '';
  const endpoint = getLocalSelfHostedEndpoint();
  if (!endpoint) return '';
  return buildSelfHostedCoverUrl(endpoint.baseUrl, endpoint.token, activeServer.value.id, coverId);
};

const trackCoverUrl = (track: SelfHostedTrackItem): string => coverUrlById(track.coverId);

const loadServers = async () => {
  const reqId = ++activeLoadServersReqId;
  loadingServers.value = true;
  try {
    const list = await listSelfHostedServers();
    if (reqId !== activeLoadServersReqId) return;
    servers.value = list;
    browseError.value = '';
    browseAuthError.value = false;
    emit('servers-changed', list.length);
    if (list.length === 0) {
      selectedServerId.value = '';
      activeTab.value = 'servers';
      return;
    }
    if (!selectedServerId.value || !list.some((s) => s.id === selectedServerId.value)) {
      selectedServerId.value = list[0].id;
    }
  } catch (err: any) {
    if (reqId !== activeLoadServersReqId) return;
    browseError.value = err?.message || '读取服务器列表失败';
  } finally {
    if (reqId === activeLoadServersReqId) {
      loadingServers.value = false;
    }
  }
};

const runBrowse = async () => {
  const srv = activeServer.value;
  if (!srv) return;
  abortActiveBrowse();
  const reqId = ++activeBrowseReqId;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  browseAbortController = controller;
  browsing.value = true;
  browseError.value = '';
  browseAuthError.value = false;
  failedCovers.clear();
  try {
    const res = await browseSelfHostedLibrary(
      {
        serverId: srv.id,
        ...(srv.type === 'webdav' ? { path: currentWebDavPath.value || srv.rootPath || '/' } : {}),
        ...(searchQuery.value.trim() ? { query: searchQuery.value.trim() } : {}),
        ...(srv.type === 'subsonic' && selectedPlaylistId.value ? { playlistId: selectedPlaylistId.value } : {}),
        ...(srv.type === 'subsonic' && selectedAlbumId.value ? { albumId: selectedAlbumId.value } : {}),
        ...(srv.type === 'subsonic' && !selectedAlbumId.value && selectedArtistId.value
          ? { artistId: selectedArtistId.value }
          : {}),
        ...(srv.type === 'subsonic' &&
        !selectedPlaylistId.value &&
        !selectedAlbumId.value &&
        !selectedArtistId.value &&
        !searchQuery.value.trim()
          ? { view: subsonicView.value }
          : {})
      },
      controller ? { signal: controller.signal } : undefined
    );
    if (reqId !== activeBrowseReqId) return;
    // 切换视图/歌单/专辑时仅保留同一服务器的已有歌单栏，防止跨服歌单错位
    const keepPlaylists =
      srv.type === 'subsonic' &&
      res.playlists.length === 0 &&
      browseState.value.serverId === srv.id &&
      browseState.value.playlists.length > 0
        ? browseState.value.playlists
        : res.playlists;
    browseState.value = { ...res, playlists: keepPlaylists };
    if (srv.type === 'webdav') {
      currentWebDavPath.value = res.currentPath || srv.rootPath || '/';
    }
  } catch (err: any) {
    if (reqId !== activeBrowseReqId || err?.name === 'AbortError') return;
    browseError.value = err?.message || '读取曲库失败';
    browseAuthError.value = Boolean(err?.authError || err?.statusCode === 401);
    browseState.value = {
      code: 500,
      serverId: srv.id,
      serverType: srv.type,
      currentPath: currentWebDavPath.value || srv.rootPath || '/',
      parentPath: null,
      folders: [],
      playlists: browseState.value.serverId === srv.id ? browseState.value.playlists : [],
      albums: [],
      artists: [],
      tracks: []
    };
  } finally {
    if (reqId === activeBrowseReqId) {
      browsing.value = false;
      if (browseAbortController === controller) {
        browseAbortController = null;
      }
    }
  }
};

const cancelSearchDebounce = () => {
  if (searchDebounceTimer !== null) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
};

const selectServer = (serverId: string) => {
  cancelSearchDebounce();
  selectedServerId.value = serverId;
  searchQuery.value = '';
  subsonicView.value = 'random';
  selectedPlaylistId.value = '';
  selectedAlbumId.value = '';
  selectedAlbumName.value = '';
  selectedArtistId.value = '';
  selectedArtistName.value = '';
  const srv = servers.value.find((s) => s.id === serverId);
  currentWebDavPath.value = srv?.type === 'webdav' ? srv.rootPath || '/' : '';
  browseState.value.playlists = [];
  void runBrowse();
};

const openServerBrowse = (serverId: string) => {
  activeTab.value = 'browse';
  selectServer(serverId);
};

const refreshBrowse = () => {
  void runBrowse();
};

const scheduleDebouncedSearch = () => {
  cancelSearchDebounce();
  searchDebounceTimer = setTimeout(() => {
    searchDebounceTimer = null;
    if (activeServer.value?.type === 'subsonic' && searchQuery.value.trim()) {
      selectedPlaylistId.value = '';
      selectedAlbumId.value = '';
      selectedAlbumName.value = '';
      selectedArtistId.value = '';
      selectedArtistName.value = '';
    }
    void runBrowse();
  }, 350);
};

const handleSearchSubmit = () => {
  cancelSearchDebounce();
  if (activeServer.value?.type === 'subsonic') {
    selectedPlaylistId.value = '';
    selectedAlbumId.value = '';
    selectedAlbumName.value = '';
    selectedArtistId.value = '';
    selectedArtistName.value = '';
  }
  void runBrowse();
};

const clearSearch = () => {
  cancelSearchDebounce();
  searchQuery.value = '';
  void runBrowse();
};

const selectSubsonicView = (view: SelfHostedSubsonicView) => {
  cancelSearchDebounce();
  subsonicView.value = view;
  selectedPlaylistId.value = '';
  selectedAlbumId.value = '';
  selectedAlbumName.value = '';
  selectedArtistId.value = '';
  selectedArtistName.value = '';
  searchQuery.value = '';
  void runBrowse();
};

const selectSubsonicPlaylist = (playlistId: string) => {
  cancelSearchDebounce();
  selectedPlaylistId.value = playlistId;
  selectedAlbumId.value = '';
  selectedAlbumName.value = '';
  selectedArtistId.value = '';
  selectedArtistName.value = '';
  searchQuery.value = '';
  void runBrowse();
};

const openSubsonicArtist = (artist: SelfHostedArtistItem) => {
  cancelSearchDebounce();
  selectedArtistId.value = artist.id;
  selectedArtistName.value = artist.name;
  selectedAlbumId.value = '';
  selectedAlbumName.value = '';
  selectedPlaylistId.value = '';
  searchQuery.value = '';
  void runBrowse();
};

const openSubsonicAlbum = (album: SelfHostedAlbumItem) => {
  cancelSearchDebounce();
  selectedAlbumId.value = album.id;
  selectedAlbumName.value = album.name;
  selectedPlaylistId.value = '';
  searchQuery.value = '';
  void runBrowse();
};

const navigateSubsonicBack = () => {
  cancelSearchDebounce();
  if (selectedAlbumId.value) {
    selectedAlbumId.value = '';
    selectedAlbumName.value = '';
  } else if (selectedArtistId.value) {
    selectedArtistId.value = '';
    selectedArtistName.value = '';
  }
  void runBrowse();
};

const navigateWebDavPath = (path: string) => {
  cancelSearchDebounce();
  currentWebDavPath.value = path;
  searchQuery.value = '';
  void runBrowse();
};

const playTrackAt = async (index: number) => {
  const srv = activeServer.value;
  if (!srv || browseState.value.tracks.length === 0) return;
  const songs = browseState.value.tracks.map((tr) => toSelfHostedSongResult(srv, tr));
  const safeIdx = Math.max(0, Math.min(index, songs.length - 1));
  playerStore.setPlayList(songs);
  await playerStore.setPlay(songs[safeIdx]);
  message.success(`正在播放：${songs[safeIdx].name}`);
};

const importCurrentTracksAsPlaylist = () => {
  const srv = activeServer.value;
  if (!srv || browseState.value.tracks.length === 0) return;
  const songs = stripSelfHostedSessionTokensForStorage(
    browseState.value.tracks.map((tr) =>
      toSelfHostedSongResult(srv, tr, { includeAuthInUrls: false })
    )
  );
  const plObj = browseState.value.playlists.find((p) => p.id === selectedPlaylistId.value);
  const pathTail =
    srv.type === 'webdav' && browseState.value.currentPath && browseState.value.currentPath !== '/'
      ? browseState.value.currentPath.split('/').filter(Boolean).pop() || ''
      : '';
  const playlistName = plObj
    ? `${srv.name} · ${plObj.name}`
    : selectedAlbumName.value
      ? `${srv.name} · ${selectedAlbumName.value}`
      : pathTail
        ? `${srv.name} · ${pathTail}`
        : `${srv.name} 曲库`;

  try {
    const raw = localStorage.getItem(CUSTOM_PLAYLISTS_STORAGE_KEY);
    const existing = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(existing) ? existing : [];
    const now = Date.now();
    const newPlaylist = {
      id: `custom_sh_${now}`,
      name: playlistName,
      updatedAt: now,
      tracks: songs
    };
    list.unshift(newPlaylist);
    const saved = safeSetStorageString(
      localStorage,
      CUSTOM_PLAYLISTS_STORAGE_KEY,
      JSON.stringify(list.slice(0, 100))
    );
    if (!saved) {
      message.error('保存歌单失败，请检查本地存储空间');
      return;
    }
    syncTombstoneStore.recordPlaylistUpsert(
      newPlaylist.id,
      songs.map((s) => s.id),
      now
    );
    emit('playlist-imported');
    message.success(`已将 ${songs.length} 首歌曲保存到自定义歌单「${playlistName}」`);
  } catch {
    message.error('保存歌单失败，请检查本地存储空间');
  }
};

const handleTestForm = async () => {
  const check = validateSelfHostedServerForm(form, Boolean(editingServerId.value));
  if (!check.valid) {
    formFeedbackOk.value = false;
    formFeedback.value = check.error || '配置校验未通过';
    return;
  }
  testingForm.value = true;
  formFeedback.value = '';
  try {
    const res = await testSelfHostedServer({
      ...(editingServerId.value ? { id: editingServerId.value } : {}),
      type: form.type,
      baseUrl: check.normalizedBaseUrl || form.baseUrl,
      username: form.username,
      password: form.password,
      rootPath: check.normalizedRootPath || form.rootPath,
      allowLanHttp: form.allowLanHttp
    });
    formFeedbackOk.value = res.ok;
    formFeedback.value = res.message;
  } catch (err: any) {
    formFeedbackOk.value = false;
    formFeedback.value = err?.message || '连接测试失败';
  } finally {
    testingForm.value = false;
  }
};

const handleSaveForm = async () => {
  const check = validateSelfHostedServerForm(form, Boolean(editingServerId.value));
  if (!check.valid) {
    formFeedbackOk.value = false;
    formFeedback.value = check.error || '配置校验未通过';
    return;
  }
  savingForm.value = true;
  formFeedback.value = '';
  try {
    const res = await saveSelfHostedServer({
      ...(editingServerId.value ? { id: editingServerId.value } : {}),
      name: form.name,
      type: form.type,
      baseUrl: check.normalizedBaseUrl || form.baseUrl,
      username: form.username,
      password: form.password,
      rootPath: check.normalizedRootPath || form.rootPath,
      allowLanHttp: form.allowLanHttp
    });
    formFeedbackOk.value = res.ok;
    formFeedback.value = res.message;
    if (res.ok) {
      message.success(res.message);
      const savedId = res.server?.id || editingServerId.value;
      resetForm();
      await loadServers();
      if (savedId) {
        openServerBrowse(savedId);
      }
    }
  } catch (err: any) {
    formFeedbackOk.value = false;
    formFeedback.value = err?.message || '保存失败';
  } finally {
    savingForm.value = false;
  }
};

const testSavedServer = async (srv: SelfHostedServerSummary) => {
  testingId.value = srv.id;
  try {
    const res = await testSelfHostedServer({ id: srv.id });
    if (res.ok) message.success(`${srv.name}：${res.message}`);
    else message.warning(`${srv.name}：${res.message}`);
  } catch (err: any) {
    message.error(err?.message || '测试连接失败');
  } finally {
    testingId.value = '';
  }
};

const removeServer = async (srv: SelfHostedServerSummary) => {
  try {
    const res = await deleteSelfHostedServer(srv.id);
    if (res.ok) {
      message.success(`已删除「${srv.name}」`);
      if (editingServerId.value === srv.id) resetForm();
      await loadServers();
      if (activeTab.value === 'browse' && activeServer.value) {
        void runBrowse();
      }
    } else {
      message.error(res.message);
    }
  } catch (err: any) {
    message.error(err?.message || '删除失败');
  }
};

watch(
  () => props.show,
  async (open) => {
    if (!open) {
      cancelSearchDebounce();
      abortActiveBrowse();
      activeBrowseReqId++;
      browsing.value = false;
      showPassword.value = false;
      return;
    }
    await loadServers();
    if (!props.show) return;
    if (servers.value.length > 0 && activeTab.value === 'browse') {
      void runBrowse();
    }
  }
);
</script>

<style scoped>
.selfhosted-scroll-area {
  -webkit-overflow-scrolling: touch;
  touch-action: pan-y;
}

.sh-secret-masked {
  -webkit-text-security: disc;
}
</style>
