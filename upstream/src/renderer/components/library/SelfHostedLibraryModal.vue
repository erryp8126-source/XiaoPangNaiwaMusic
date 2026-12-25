<template>
  <n-modal
    v-model:show="visible"
    :z-index="12000"
    preset="card"
    title="个人自托管曲库"
    style="width: min(640px, 95vw); max-height: 92vh"
    :content-style="{ padding: '10px 14px 14px' }"
  >
    <div class="space-y-3">
      <!-- 顶部视图切换 -->
      <div class="flex items-center justify-between gap-2 flex-wrap">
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
      <div v-if="activeTab === 'browse'" class="space-y-3">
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

            <!-- Navidrome 歌单快捷条 -->
            <div
              v-if="activeServer.type === 'subsonic' && browseState.playlists.length > 0"
              class="flex items-center gap-1.5 flex-wrap"
            >
              <button
                type="button"
                class="px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors"
                :class="
                  !selectedPlaylistId
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-[#FFC533] dark:text-[#1E1404] dark:border-[#FFC533]'
                    : 'bg-white dark:bg-[#1C1C22] border-slate-200/80 dark:border-white/[0.08] text-slate-600 dark:text-[#A1A1AA]'
                "
                @click="selectSubsonicPlaylist('')"
              >
                随机推荐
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

          <!-- 错误提示（认证/连接异常提供一键跳转编辑） -->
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

          <!-- 内容滚动列表 -->
          <n-scrollbar style="max-height: min(50vh, 440px)">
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
                </div>
              </div>

              <div
                v-if="!browseError && browseState.folders.length === 0 && browseState.tracks.length === 0"
                class="py-8 text-center text-xs text-slate-400"
              >
                当前目录或搜索条件下没有音频文件
              </div>
            </div>
          </n-scrollbar>
        </template>
      </div>

      <!-- ==================== 服务器管理 ==================== -->
      <div v-else class="space-y-3">
        <n-scrollbar style="max-height: min(62vh, 520px)">
          <div class="space-y-3 pr-1">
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
                  <span>检测到局域网 HTTP 地址，需开启内网访问开关</span>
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
                  <input
                    v-model="form.password"
                    type="password"
                    name="sh_secret"
                    autocomplete="off"
                    :placeholder="
                      editingServerId && form.hasSecret
                        ? '已存密，留空保持不变'
                        : form.type === 'subsonic'
                          ? '密码或 API 口令（必填）'
                          : '密码 / 应用专用密码'
                    "
                    class="w-full h-9 px-3 rounded-xl text-xs bg-slate-50 dark:bg-[#1C1C22] text-slate-800 dark:text-[#FAFAFA] border border-slate-200/80 dark:border-white/[0.08] focus:outline-none focus:border-sky-400"
                  />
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
        </n-scrollbar>
      </div>
    </div>
  </n-modal>
</template>

<script setup lang="ts">
import { useMessage } from 'naive-ui';
import { computed, reactive, ref, watch } from 'vue';

import { usePlayerStore } from '@/store/modules/player';
import {
  browseSelfHostedLibrary,
  buildSelfHostedCoverUrl,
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
  type SelfHostedBrowseResponse,
  type SelfHostedServerFormInput,
  type SelfHostedServerSummary,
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
}>();

const message = useMessage();
const playerStore = usePlayerStore();

const visible = computed({
  get: () => props.show,
  set: (v: boolean) => emit('update:show', v)
});

const activeTab = ref<'browse' | 'servers'>('browse');
const servers = ref<SelfHostedServerSummary[]>([]);
const loadingServers = ref(false);
const selectedServerId = ref('');
const searchQuery = ref('');
const selectedPlaylistId = ref('');
const currentWebDavPath = ref('');
const browsing = ref(false);
const browseError = ref('');
const browseAuthError = ref(false);
const failedCovers = reactive(new Set<string>());

const browseState = ref<SelfHostedBrowseResponse>({
  code: 200,
  serverId: '',
  serverType: 'subsonic',
  currentPath: '/',
  parentPath: null,
  folders: [],
  playlists: [],
  tracks: []
});

const editingServerId = ref('');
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

const isCurrentTrack = (track: SelfHostedTrackItem): boolean => {
  const srv = activeServer.value;
  const cur = playerStore.playMusic;
  if (!srv || !cur) return false;
  if (cur.selfHostedTrack?.serverId === srv.id && cur.selfHostedTrack?.itemId === track.itemId) {
    return true;
  }
  return String(cur.id || '') === `sh_${srv.id}_${stableSelfHostedTrackHash(track.itemId)}`;
};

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

const trackCoverUrl = (track: SelfHostedTrackItem): string => {
  if (!track.coverId || !activeServer.value) return '';
  const endpoint = getLocalSelfHostedEndpoint();
  if (!endpoint) return '';
  return buildSelfHostedCoverUrl(endpoint.baseUrl, endpoint.token, activeServer.value.id, track.coverId);
};

const loadServers = async () => {
  loadingServers.value = true;
  try {
    const list = await listSelfHostedServers();
    servers.value = list;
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
    browseError.value = err?.message || '读取服务器列表失败';
  } finally {
    loadingServers.value = false;
  }
};

const runBrowse = async () => {
  const srv = activeServer.value;
  if (!srv) return;
  browsing.value = true;
  browseError.value = '';
  browseAuthError.value = false;
  failedCovers.clear();
  try {
    const res = await browseSelfHostedLibrary({
      serverId: srv.id,
      ...(srv.type === 'webdav' ? { path: currentWebDavPath.value || srv.rootPath || '/' } : {}),
      ...(searchQuery.value.trim() ? { query: searchQuery.value.trim() } : {}),
      ...(srv.type === 'subsonic' && selectedPlaylistId.value ? { playlistId: selectedPlaylistId.value } : {})
    });
    // 切换歌单时保留已有歌单栏，方便继续切换其他 Navidrome 歌单
    const keepPlaylists =
      srv.type === 'subsonic' && res.playlists.length === 0 && (selectedPlaylistId.value || searchQuery.value.trim())
        ? browseState.value.playlists
        : res.playlists;
    browseState.value = { ...res, playlists: keepPlaylists };
    if (srv.type === 'webdav') {
      currentWebDavPath.value = res.currentPath || srv.rootPath || '/';
    }
  } catch (err: any) {
    browseError.value = err?.message || '读取曲库失败';
    browseAuthError.value = Boolean(err?.authError || err?.statusCode === 401);
    browseState.value = {
      code: 500,
      serverId: srv.id,
      serverType: srv.type,
      currentPath: currentWebDavPath.value || srv.rootPath || '/',
      parentPath: null,
      folders: [],
      playlists: browseState.value.playlists,
      tracks: []
    };
  } finally {
    browsing.value = false;
  }
};

const selectServer = (serverId: string) => {
  selectedServerId.value = serverId;
  searchQuery.value = '';
  selectedPlaylistId.value = '';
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

const handleSearchSubmit = () => {
  if (activeServer.value?.type === 'subsonic') {
    selectedPlaylistId.value = '';
  }
  void runBrowse();
};

const clearSearch = () => {
  searchQuery.value = '';
  void runBrowse();
};

const selectSubsonicPlaylist = (playlistId: string) => {
  selectedPlaylistId.value = playlistId;
  searchQuery.value = '';
  void runBrowse();
};

const navigateWebDavPath = (path: string) => {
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
    : pathTail
      ? `${srv.name} · ${pathTail}`
      : `${srv.name} 曲库`;

  try {
    const raw = localStorage.getItem(CUSTOM_PLAYLISTS_STORAGE_KEY);
    const existing = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(existing) ? existing : [];
    list.unshift({
      id: `custom_sh_${Date.now()}`,
      name: playlistName,
      updatedAt: Date.now(),
      tracks: songs
    });
    localStorage.setItem(CUSTOM_PLAYLISTS_STORAGE_KEY, JSON.stringify(list));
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
    if (!open) return;
    await loadServers();
    if (servers.value.length > 0 && activeTab.value === 'browse') {
      void runBrowse();
    }
  }
);
</script>
