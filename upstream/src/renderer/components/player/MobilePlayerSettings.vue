<template>
  <Teleport to="body">
    <Transition name="settings-drawer">
      <div
        v-if="visible"
        class="fixed inset-0 z-[99999] flex items-end justify-center"
        @click.self="close"
      >
        <!-- 遮罩层 -->
        <div class="absolute inset-0 bg-black/65" @click="close"></div>

        <!-- 弹窗内容 - 高对比度暗夜实底磨砂面板 -->
        <div
          class="relative w-full max-w-lg bg-[#131316]/[0.97] backdrop-blur-2xl rounded-t-[28px] overflow-hidden max-h-[85vh] flex flex-col border-t border-white/[0.08] shadow-2xl"
        >
          <!-- 顶部拖拽条 -->
          <div class="flex justify-center pt-3 pb-2 flex-shrink-0">
            <div class="w-10 h-1 rounded-full bg-slate-500"></div>
          </div>

          <!-- 标题栏 -->
          <div class="flex items-center justify-between px-5 pb-4 flex-shrink-0">
            <h2 class="text-lg font-bold text-white tracking-tight">
              {{ t('player.settings.title') }}
            </h2>
            <button
              @click="close"
              class="w-8 h-8 rounded-full flex items-center justify-center bg-slate-800 border border-slate-700 text-slate-200 active:scale-90 transition-all"
            >
              <i class="ri-close-line text-xl"></i>
            </button>
          </div>

          <!-- 内容区域 -->
          <div
            class="flex-1 overflow-y-auto px-5 pb-6"
            :style="{ paddingBottom: `calc(24px + var(--safe-area-inset-bottom, 0px))` }"
          >
            <!-- Android / iOS 原生快捷操作 -->
            <div v-if="isAndroid" class="mb-6">
              <div
                class="grid gap-2.5"
                :class="
                  nativeCapabilities.supportsFloatingLyric && nativeCapabilities.supportsEq
                    ? 'grid-cols-3'
                    : 'grid-cols-2'
                "
              >
                <button
                  @click="handleDownloadCurrent"
                  class="flex flex-col items-center justify-center gap-1.5 py-3.5 rounded-2xl bg-slate-800/95 border border-slate-700 text-slate-100 active:scale-95 transition-all"
                >
                  <i class="ri-download-cloud-2-line text-xl text-amber-400"></i>
                  <span class="text-xs font-semibold">下载歌曲</span>
                </button>
                <button
                  v-if="nativeCapabilities.supportsFloatingLyric"
                  @click="toggleAndroidFloatingLyric"
                  class="flex flex-col items-center justify-center gap-1.5 py-3.5 rounded-2xl transition-all active:scale-95 border"
                  :class="
                    floatingLyricOn
                      ? 'bg-amber-500/25 border-amber-400/60 text-amber-200'
                      : 'bg-slate-800/95 border-slate-700 text-slate-100'
                  "
                >
                  <i class="ri-closed-captioning-line text-xl" :class="floatingLyricOn ? 'text-amber-300' : 'text-emerald-400'"></i>
                  <span class="text-xs font-semibold">{{ floatingLyricOn ? '关闭桌面词' : '桌面歌词' }}</span>
                </button>
                <button
                  v-if="nativeCapabilities.supportsEq"
                  @click="openEqModal"
                  class="flex flex-col items-center justify-center gap-1.5 py-3.5 rounded-2xl transition-all active:scale-95 border"
                  :class="
                    eqEnabled
                      ? 'bg-sky-500/25 border-sky-400/60 text-sky-200'
                      : 'bg-slate-800/95 border-slate-700 text-slate-100'
                  "
                >
                  <i class="ri-equalizer-line text-xl text-sky-400"></i>
                  <span class="text-xs font-semibold">{{ eqEnabled ? '均衡器 · 开' : '均衡器 EQ' }}</span>
                </button>
                <button
                  v-if="!nativeCapabilities.supportsFloatingLyric && !nativeCapabilities.supportsEq"
                  @click="handleOpenLibrary"
                  class="flex flex-col items-center justify-center gap-1.5 py-3.5 rounded-2xl bg-slate-800/95 border border-slate-700 text-slate-100 active:scale-95 transition-all"
                >
                  <i class="ri-folder-music-line text-xl text-sky-400"></i>
                  <span class="text-xs font-semibold">我的音乐库</span>
                </button>
              </div>
              <div
                v-if="nativeCapabilities.supportsFloatingLyric"
                class="mt-2.5 flex items-center justify-between px-4 py-3 rounded-2xl bg-slate-800/90 border border-slate-700/80"
              >
                <div class="pr-3">
                  <div class="text-sm font-semibold text-white">横屏时自动隐藏桌面歌词</div>
                  <div class="text-xs text-slate-400 mt-0.5">
                    横屏暂隐悬浮窗，切回竖屏后自动恢复显示
                  </div>
                </div>
                <n-switch
                  :value="floatingLyricHideInLandscape"
                  @update:value="handleToggleFloatingLyricHideInLandscape"
                />
              </div>
              <div class="h-px bg-slate-800 my-5"></div>
            </div>

            <!-- 音源详情与缓存清理（统一收入播放页二级抽屉） -->
            <div class="mb-5 space-y-2.5">
              <div class="px-4 py-3 rounded-2xl bg-slate-800/90 border border-slate-700/80 space-y-2.5">
                <div class="flex items-start justify-between gap-2 flex-wrap">
                  <div class="min-w-0">
                    <span class="text-sm font-semibold text-white">当前音源详情</span>
                    <div class="text-xs text-slate-300 mt-1 break-words">
                      {{ t('player.reparse.currentPlaying') }}：{{ currentMetaSummary.sourceLabel }} · {{ currentMetaSummary.qualityLabel }}
                      <template v-if="currentMetaSummary.formatExtra"> · {{ currentMetaSummary.formatExtra }}</template>
                    </div>
                    <div class="text-[11px] text-slate-400 mt-0.5 break-words">
                      <template v-if="hasManualOverride">
                        本曲偏好：{{ savedPreferenceLabel }}（仅作用于本曲）
                      </template>
                      <template v-else>
                        本曲偏好：{{ t('player.reparse.autoMode') }}
                      </template>
                    </div>
                  </div>
                  <span
                    class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-200 border border-amber-400/30 shrink-0"
                  >
                    {{ currentMetaSummary.badge }}
                  </span>
                </div>

                <div class="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    v-if="showSwitchSourceControl"
                    type="button"
                    data-testid="mobile-switch-source-btn"
                    class="min-h-[44px] flex-1 min-w-[132px] px-4 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                    :class="
                      canOpenSwitcher
                        ? sourceSwitcherExpanded
                          ? 'bg-amber-500/25 border-amber-400/60 text-amber-100'
                          : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/45 text-amber-200'
                        : 'bg-slate-700/60 border-slate-600/60 text-slate-400 cursor-not-allowed'
                    "
                    :disabled="!canOpenSwitcher"
                    :aria-expanded="canOpenSwitcher ? sourceSwitcherExpanded : false"
                    aria-controls="mobile-source-switcher-panel"
                    @click="toggleSourceSwitcher"
                  >
                    <i
                      :class="
                        isSwitchingCurrentSong
                          ? 'ri-loader-4-line animate-spin text-sm'
                          : 'ri-repeat-2-line text-sm'
                      "
                    ></i>
                    <span>
                      {{
                        sourceSwitcherExpanded && canOpenSwitcher
                          ? t('player.reparse.collapseSources')
                          : t('player.reparse.switchSource')
                      }}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="mobile-open-source-settings-btn"
                    class="min-h-[44px] px-3.5 rounded-xl text-xs font-semibold text-sky-200 bg-slate-700/70 hover:bg-slate-600/80 border border-slate-600/60 flex items-center justify-center gap-1 shrink-0 transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                    @click="handleOpenSourceSettings"
                  >
                    <span>音源设置</span>
                    <i class="ri-arrow-right-s-line text-sm"></i>
                  </button>
                </div>

                <div
                  v-if="savedPreferenceMissing"
                  role="note"
                  class="rounded-xl bg-amber-500/10 border border-amber-400/25 px-3 py-2 text-xs text-amber-200/95"
                >
                  本曲指定的音源当前已停用或不存在，可切换其他已启用音源或恢复自动。
                </div>

                <div
                  v-if="showSwitchSourceControl && !canOpenSwitcher && switchDisabledReason"
                  role="note"
                  data-testid="mobile-switch-disabled-reason"
                  class="rounded-xl bg-slate-900/70 border border-slate-700 px-3 py-2 text-xs text-slate-300"
                >
                  {{ switchDisabledReason }}
                </div>

                <div
                  v-if="activeFeedbackBanner"
                  role="status"
                  aria-live="polite"
                  data-testid="mobile-source-switch-feedback"
                  class="rounded-xl px-3 py-2 text-xs border break-words"
                  :class="activeFeedbackBanner.className"
                >
                  {{ activeFeedbackBanner.text }}
                </div>

                <div
                  v-if="sourceSwitcherExpanded && canOpenSwitcher"
                  id="mobile-source-switcher-panel"
                  data-testid="mobile-source-switcher-panel"
                  class="pt-2.5 border-t border-slate-700/75 space-y-2"
                >
                  <div v-if="availableCandidates.length === 0" class="text-xs text-slate-400 py-2">
                    {{ t('player.reparse.noEnabledSources') }}
                  </div>
                  <button
                    v-for="item in availableCandidates"
                    :key="item.id"
                    type="button"
                    :data-source-id="item.id"
                    :disabled="isSwitchingSource || !switchEligibility.eligible"
                    :aria-busy="isSwitchingCurrentSong && activeSwitchingSourceId === item.id"
                    class="w-full min-h-[44px] px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left text-xs font-semibold transition-all active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-55 disabled:cursor-not-allowed"
                    :class="
                      item.isSavedPreference
                        ? 'bg-amber-500/15 border-amber-400/50 text-amber-100'
                        : 'bg-slate-900/70 hover:bg-slate-700/80 border-slate-700 text-slate-100'
                    "
                    @click="handleSelectCandidateSource(item)"
                  >
                    <span class="min-w-0 truncate">{{ item.label }}</span>
                    <span class="flex items-center gap-1.5 shrink-0">
                      <span
                        v-if="item.isSavedPreference"
                        class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-200 border border-amber-400/30"
                      >
                        {{ t('player.reparse.savedPreference') }}
                      </span>
                      <i
                        v-if="isSwitchingCurrentSong && activeSwitchingSourceId === item.id"
                        class="ri-loader-4-line animate-spin text-sm text-amber-300"
                      ></i>
                    </span>
                  </button>
                </div>

                <button
                  v-if="hasManualOverride && currentSongId"
                  type="button"
                  data-testid="mobile-restore-auto-btn"
                  class="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/60 hover:bg-slate-700/70 text-xs font-semibold text-rose-200 flex items-center justify-center gap-1.5 transition-all active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                  @click="handleRestoreAutoSource"
                >
                  <i class="ri-refresh-line text-sm"></i>
                  <span>{{ t('player.reparse.restoreAuto') }}</span>
                </button>
              </div>

              <div
                v-if="nativeCapabilities.supportsAudioCache"
                class="flex items-center justify-between px-4 py-3 rounded-2xl bg-slate-800/90 border border-slate-700/80"
              >
                <div class="pr-3">
                  <div class="text-sm font-semibold text-white">音频边听缓存</div>
                  <div class="text-xs text-slate-400 mt-0.5">
                    当前占用 {{ audioCacheSizeText }} / {{ audioCacheMaxLabel }}（清理不影响已下载与收藏）
                  </div>
                </div>
                <button
                  type="button"
                  class="px-3.5 py-1.5 rounded-full text-xs font-bold bg-slate-700 hover:bg-slate-600 text-slate-100 active:scale-95 transition-all flex-shrink-0"
                  @click="handleClearCacheInDrawer"
                >
                  清理缓存
                </button>
              </div>

              <!-- 播放与音源诊断（默认折叠，仅展示匿名统计与音源冷却状态） -->
              <div
                data-testid="mobile-diagnostics-card"
                class="rounded-2xl bg-slate-800/90 border border-slate-700/80 overflow-hidden"
              >
                <button
                  type="button"
                  data-testid="mobile-diagnostics-toggle"
                  :aria-expanded="diagnosticsExpanded"
                  class="w-full min-h-[44px] px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors hover:bg-slate-700/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                  @click="toggleDiagnosticsPanel"
                >
                  <div class="min-w-0">
                    <div class="text-sm font-semibold text-white">播放与音源诊断</div>
                    <div class="text-xs text-slate-400 mt-0.5 break-words">
                      {{ diagnosticsCollapsedSubtitle }}
                    </div>
                  </div>
                  <i
                    class="ri-arrow-down-s-line text-lg text-slate-300 transition-transform flex-shrink-0"
                    :class="diagnosticsExpanded ? 'rotate-180' : ''"
                  ></i>
                </button>

                <div
                  v-if="diagnosticsExpanded"
                  data-testid="mobile-diagnostics-body"
                  class="px-4 pb-3.5 pt-1 border-t border-slate-700/70 space-y-3"
                >
                  <div class="grid grid-cols-3 gap-2">
                    <div class="rounded-xl bg-slate-900/70 border border-slate-700/70 px-2.5 py-2">
                      <div class="text-[11px] text-slate-400">就绪中位数</div>
                      <div class="text-xs font-bold text-white mt-0.5">
                        {{ coordinatorDiag.p50StartMs !== null ? `${coordinatorDiag.p50StartMs}ms` : '--' }}
                      </div>
                    </div>
                    <div class="rounded-xl bg-slate-900/70 border border-slate-700/70 px-2.5 py-2">
                      <div class="text-[11px] text-slate-400">就绪 P90</div>
                      <div class="text-xs font-bold text-white mt-0.5">
                        {{ coordinatorDiag.p90StartMs !== null ? `${coordinatorDiag.p90StartMs}ms` : '--' }}
                      </div>
                    </div>
                    <div class="rounded-xl bg-slate-900/70 border border-slate-700/70 px-2.5 py-2">
                      <div class="text-[11px] text-slate-400">缓存命中</div>
                      <div class="text-xs font-bold text-white mt-0.5">
                        {{
                          coordinatorDiag.cacheHitRatePct !== null
                            ? `${coordinatorDiag.cacheHitRatePct}%`
                            : '--'
                        }}
                      </div>
                    </div>
                  </div>

                  <div class="text-[11px] text-slate-400">
                    近 {{ coordinatorDiag.sampleCount }} 次点播 · 就绪 {{ coordinatorDiag.playingCount }} · 换源 {{ coordinatorDiag.totalRotations }} · 重试 {{ coordinatorDiag.retryCount }}
                    <div v-if="coordinatorDiag.playingCount < coordinatorDiag.sampleCount">
                      超时 {{ coordinatorDiag.outcomes.timeout ?? 0 }} · 无音源 {{ coordinatorDiag.outcomes['no-source'] ?? 0 }} · 取消 {{ coordinatorDiag.outcomes.cancelled ?? 0 }}
                      <span v-if="coordinatorDiag.outcomes['autoplay-blocked']"> · 自动播放受限 {{ coordinatorDiag.outcomes['autoplay-blocked'] }}</span>
                    </div>
                    <div v-if="coordinatorDiag.maxStartMs !== null" class="mt-1">
                      最慢 {{ coordinatorDiag.maxStartMs }}ms。耗时从查找音源算到确认就绪，包含重试，只计成功点播。
                    </div>
                  </div>

                  <div v-if="isAndroidRuntime" class="space-y-1.5">
                    <div class="flex items-center justify-between">
                      <span class="text-xs font-semibold text-slate-200">本机音源冷却状态</span>
                      <span v-if="diagnosticsLoading" class="text-[11px] text-amber-300">刷新中...</span>
                    </div>
                    <div v-if="nativeDiag" class="flex flex-wrap gap-1.5">
                      <span
                        v-for="pill in diagnosticsSourcePills"
                        :key="pill.key"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border"
                        :class="
                          pill.coolingDown
                            ? 'bg-amber-500/15 border-amber-400/40 text-amber-200'
                            : 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                        "
                      >
                        <span
                          class="w-1.5 h-1.5 rounded-full"
                          :class="pill.coolingDown ? 'bg-amber-400' : 'bg-emerald-400'"
                        ></span>
                        <span>{{ pill.label }}</span>
                        <span class="opacity-80">{{ pill.coolingDown ? '冷却' : '正常' }}</span>
                      </span>
                    </div>
                    <div v-else-if="!diagnosticsLoading" class="text-[11px] text-slate-400">
                      暂未读取到本机引擎状态，可点击下方刷新重试
                    </div>
                  </div>

                  <div v-if="diagnosticsHighlightChips.length > 0" class="flex flex-wrap gap-1.5">
                    <span
                      v-for="chip in diagnosticsHighlightChips"
                      :key="chip"
                      class="px-2 py-0.5 rounded-md text-[11px] bg-slate-900/80 border border-slate-700/80 text-slate-300"
                    >
                      {{ chip }}
                    </span>
                  </div>

                  <div class="flex items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      data-testid="mobile-diagnostics-refresh"
                      :disabled="diagnosticsLoading"
                      class="flex-1 min-h-[44px] px-3 py-2 rounded-xl border border-slate-600/80 bg-slate-900/70 hover:bg-slate-700/70 text-xs font-semibold text-slate-100 flex items-center justify-center gap-1.5 transition-all active:scale-[0.99] disabled:opacity-55"
                      @click="refreshPlaybackDiagnostics"
                    >
                      <i
                        class="ri-refresh-line text-sm"
                        :class="diagnosticsLoading ? 'animate-spin text-amber-300' : ''"
                      ></i>
                      <span>刷新</span>
                    </button>
                    <button
                      type="button"
                      data-testid="mobile-diagnostics-copy"
                      class="flex-1 min-h-[44px] px-3 py-2 rounded-xl border border-amber-400/40 bg-amber-500/15 hover:bg-amber-500/25 text-xs font-semibold text-amber-100 flex items-center justify-center gap-1.5 transition-all active:scale-[0.99]"
                      @click="handleCopyDiagnosticsSummary"
                    >
                      <i class="ri-file-copy-line text-sm"></i>
                      <span>复制脱敏摘要</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- 封面动态弥散背景 & 省电模式开关 -->
            <div class="mb-5 space-y-2.5">
              <div
                class="flex items-center justify-between px-4 py-3 rounded-2xl bg-[#1C1C22]/90 border border-white/[0.08]"
              >
                <div class="pr-3">
                  <div class="text-sm font-semibold text-white">动态背景</div>
                  <div class="text-xs text-zinc-400 mt-0.5">
                    随专辑封面主色调平滑渐变播放页与迷你播放条背景
                  </div>
                </div>
                <n-switch
                  :value="dynamicBackgroundEnabled"
                  @update:value="toggleDynamicBackground"
                />
              </div>

              <div
                class="flex items-center justify-between px-4 py-3 rounded-2xl bg-[#1C1C22]/90 border border-white/[0.08]"
              >
                <div class="pr-3">
                  <div class="text-sm font-semibold text-white">省电模式（减少动态效果）</div>
                  <div class="text-xs text-zinc-400 mt-0.5">
                    停止黑胶持续旋转并关闭弥散流光与高斯模糊
                  </div>
                </div>
                <n-switch
                  :value="powerSavingModeEnabled"
                  @update:value="togglePowerSavingMode"
                />
              </div>
            </div>

            <!-- 播放速度 -->
            <div class="mb-6">
              <div class="flex items-center justify-between mb-3">
                <span class="text-sm font-semibold text-white">
                  {{ t('player.settings.playbackSpeed') }}
                </span>
                <span class="text-sm text-amber-300 font-bold">{{ playbackRate }}x</span>
              </div>
              <div class="flex flex-wrap gap-2">
                <button
                  v-for="option in speedOptions"
                  :key="option"
                  @click="setSpeed(option)"
                  class="px-4 py-2 rounded-full text-sm font-semibold transition-all active:scale-95 border"
                  :class="
                    playbackRate === option
                      ? 'bg-gradient-to-r from-amber-600 to-orange-600 border-amber-400/50 text-white shadow-lg shadow-amber-600/25'
                      : 'bg-slate-800 border-slate-700 text-slate-100 hover:bg-slate-700'
                  "
                >
                  {{ option }}x
                </button>
              </div>
            </div>

            <!-- 分隔线 -->
            <div class="h-px bg-slate-800 my-5"></div>

            <!-- 定时关闭 -->
            <div>
              <div class="flex items-center justify-between mb-3">
                <span class="text-sm font-semibold text-white">
                  {{ t('player.sleepTimer.title') }}
                </span>
                <span v-if="hasTimerActive" class="text-sm text-amber-300 font-bold">
                  {{ timerStatusText }}
                </span>
              </div>

              <!-- 已激活状态 -->
              <div v-if="hasTimerActive" class="space-y-3">
                <div class="p-4 rounded-2xl bg-amber-500/20 border border-amber-400/40">
                  <div class="flex items-center justify-between">
                    <div class="flex items-center gap-3">
                      <i class="ri-timer-line text-amber-300 text-xl"></i>
                      <span class="text-amber-200 font-semibold">
                        {{ timerDisplayText }}
                      </span>
                    </div>
                    <button
                      @click="cancelTimer"
                      class="px-3.5 py-1.5 rounded-full text-xs font-semibold bg-rose-500/30 border border-rose-400/40 text-rose-100 hover:bg-rose-500/40"
                    >
                      {{ t('player.sleepTimer.cancel') }}
                    </button>
                  </div>
                </div>
              </div>

              <!-- 未激活状态 - 设置选项 -->
              <div v-else class="space-y-4">
                <!-- 按时间 -->
                <div>
                  <p class="text-xs font-medium text-slate-300 mb-2">
                    {{ t('player.sleepTimer.timeMode') }}
                  </p>
                  <div class="flex flex-wrap gap-2">
                    <button
                      v-for="minutes in [15, 30, 60, 90]"
                      :key="minutes"
                      @click="setTimeTimer(minutes)"
                      class="px-4 py-2 rounded-full text-sm font-medium bg-slate-800 border border-slate-700 text-slate-100 active:scale-95 transition-all"
                    >
                      {{ minutes }}{{ t('player.sleepTimer.minutes') }}
                    </button>
                  </div>
                  <!-- 自定义时间 -->
                  <div class="flex items-center gap-2 mt-3">
                    <div class="flex items-center flex-1 bg-slate-800 rounded-full overflow-hidden border border-slate-700">
                      <button
                        @click="decreaseMinutes"
                        class="w-10 h-10 flex items-center justify-center text-slate-200 active:bg-slate-700"
                      >
                        <i class="ri-subtract-line text-lg"></i>
                      </button>
                      <input
                        v-model="customMinutes"
                        type="text"
                        inputmode="numeric"
                        pattern="[0-9]*"
                        placeholder="分钟"
                        class="flex-1 px-2 py-2 text-sm text-center bg-transparent text-white border-0 outline-none placeholder-slate-400"
                        @input="handleMinutesInput"
                      />
                      <button
                        @click="increaseMinutes"
                        class="w-10 h-10 flex items-center justify-center text-slate-200 active:bg-slate-700"
                      >
                        <i class="ri-add-line text-lg"></i>
                      </button>
                    </div>
                    <button
                      @click="setCustomTimeTimer"
                      :disabled="!customMinutes || Number(customMinutes) < 1"
                      class="px-5 py-2.5 rounded-full text-sm font-semibold bg-gradient-to-r from-amber-600 to-orange-600 text-white shadow-md shadow-amber-600/25 disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 transition-all"
                    >
                      {{ t('player.sleepTimer.set') }}
                    </button>
                  </div>
                </div>

                <!-- 按歌曲数 -->
                <div>
                  <p class="text-xs font-medium text-slate-300 mb-2">
                    {{ t('player.sleepTimer.songsMode') }}
                  </p>
                  <div class="flex flex-wrap gap-2">
                    <button
                      v-for="songs in [1, 3, 5, 10]"
                      :key="songs"
                      @click="setSongsTimer(songs)"
                      class="px-4 py-2 rounded-full text-sm font-medium bg-slate-800 border border-slate-700 text-slate-100 hover:bg-slate-700"
                    >
                      {{ songs }}{{ t('player.sleepTimer.songs') }}
                    </button>
                  </div>
                </div>

                <!-- 播放列表结束 -->
                <button
                  @click="setPlaylistEndTimer"
                  class="w-full py-3 rounded-2xl text-sm font-semibold bg-slate-800 border border-slate-700 text-slate-100 hover:bg-slate-700"
                >
                  {{ t('player.sleepTimer.playlistEnd') }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
    <!-- 独立高优先级 EQ 抽屉（避免 Naive UI n-modal 默认 z-index=2000 被 z-[99999] 遮挡） -->
    <Transition name="settings-drawer">
      <div
        v-if="isAndroid && nativeCapabilities.supportsEq && showEqModal"
        class="fixed inset-0 z-[100001] flex items-end justify-center"
        @click.self="closeEqModal"
      >
        <div class="absolute inset-0 bg-black/70" @click="closeEqModal"></div>
        <div
          class="relative w-full max-w-lg bg-[#0f172a]/[0.98] backdrop-blur-2xl rounded-t-[28px] overflow-hidden max-h-[88vh] flex flex-col border-t border-slate-700/80 shadow-2xl"
        >
          <div class="flex justify-center pt-3 pb-1 flex-shrink-0">
            <div class="w-10 h-1 rounded-full bg-slate-500"></div>
          </div>
          <div class="flex items-center justify-between px-5 pb-3 flex-shrink-0">
            <div class="flex items-center gap-2">
              <button
                @click="closeEqModal"
                class="w-8 h-8 rounded-full flex items-center justify-center bg-slate-800 border border-slate-700 text-slate-200 active:scale-90 transition-all"
                aria-label="返回"
              >
                <i class="ri-arrow-left-s-line text-xl"></i>
              </button>
              <h2 class="text-lg font-bold text-white tracking-tight">均衡器 (EQ)</h2>
            </div>
            <button
              @click="closeEqModal"
              class="w-8 h-8 rounded-full flex items-center justify-center bg-slate-800 border border-slate-700 text-slate-200 active:scale-90 transition-all"
              aria-label="关闭"
            >
              <i class="ri-close-line text-xl"></i>
            </button>
          </div>
          <div
            class="flex-1 overflow-y-auto px-4 pb-6"
            :style="{ paddingBottom: `calc(24px + var(--safe-area-inset-bottom, 0px))` }"
          >
            <eq-control :dark-panel="true" @change-enabled="eqEnabled = $event" />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import { useRouter } from 'vue-router';

import EqControl from '@/components/EQControl.vue';
import { useDownload } from '@/hooks/useDownload';
import { audioService } from '@/services/audioService';
import {
  buildManualSourceCandidateList,
  formatManualSourceLabel,
  isManualSourceEnabled,
  type ManualSourceOptionItem
} from '@/services/manualSourceSwitch';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import { playbackSourceCoordinator } from '@/services/playbackSourceCoordinator';
import { trackSourcePreferenceStore } from '@/services/trackSourcePreference';
import { usePlayerStore } from '@/store/modules/player';
import { useSettingsStore } from '@/store/modules/settings';
import { isAndroid } from '@/utils';
import {
  formatAudioCacheLimitMb,
  getFloatingLyricHideInLandscape,
  getNativeAudioCacheMaxMb,
  getNativeCapabilities,
  isAndroid as isNativeAndroidBridge,
  isIOSNativeEnv,
  offAndroidEvent,
  onAndroidEvent,
  registerAndroidBackHandler,
  setFloatingLyricHideInLandscape,
  triggerHaptic
} from '@/utils/androidBridge';
import { formatPlaybackBadgeText, inferPlaybackMetaFromUrl } from '@/utils/playbackMeta';
import {
  collectCoordinatorDiagnosticsSnapshot,
  DIAGNOSTIC_SOURCE_KEYS,
  DIAGNOSTIC_SOURCE_LABELS,
  fetchAndroidPlaybackDiagnostics,
  formatSanitizedDiagnosticsReport,
  type CoordinatorDiagnosticsSnapshot,
  type NativePlaybackDiagnostics
} from '@/utils/playbackSourceDiagnostics';
import requestMusic from '@/utils/request_music';
import { showBottomToast } from '@/utils/shortcutToast';

const { t } = useI18n();
const router = useRouter();
const playerStore = usePlayerStore();
const settingsStore = useSettingsStore();
const { sleepTimer, playbackRate } = storeToRefs(playerStore);
const { downloadMusic } = useDownload();
const nativeCapabilities = getNativeCapabilities();

const dynamicBackgroundEnabled = computed(
  () => settingsStore.setData?.enableDynamicBackground !== false
);

const toggleDynamicBackground = (val: boolean) => {
  triggerHaptic('selection');
  settingsStore.setSetData({ enableDynamicBackground: val });
};

const powerSavingModeEnabled = computed(
  () => Boolean(settingsStore.setData?.powerSavingMode)
);

const togglePowerSavingMode = (val: boolean) => {
  triggerHaptic('selection');
  settingsStore.setSetData({ powerSavingMode: val });
};

const handleOpenLibrary = () => {
  close();
  playerStore.setMusicFull(false);
  router.push('/library');
};

const handleOpenSourceSettings = () => {
  close();
  playerStore.setMusicFull(false);
  router.push('/set?section=sources');
};

const currentMetaSummary = computed(() => {
  const song = playerStore.playMusic;
  const meta = inferPlaybackMetaFromUrl(song?.playMusicUrl, {
    isDownloaded: Boolean(song?.isDownloadedTrack),
    fallbackQuality: settingsStore.setData?.musicQuality || 'higher',
    existing: song?.playbackMeta
  });
  const fmt = typeof meta.format === 'string' && meta.format.trim() ? meta.format.trim().toUpperCase() : '';
  const qualityLower = String(meta.qualityLabel || '').toLowerCase();
  const formatExtra = fmt && !qualityLower.includes(fmt.toLowerCase()) ? fmt : '';
  return {
    sourceLabel: meta.sourceLabel,
    qualityLabel: meta.qualityLabel,
    formatExtra,
    badge: formatPlaybackBadgeText(meta)
  };
});

const sourceSwitcherExpanded = ref(false);
const localConfigRevision = ref(0);
let switchFeedbackToken = 0;
const switchFeedback = ref<{
  songId: string;
  tone: 'success' | 'error' | 'warning' | 'info';
  text: string;
} | null>(null);

const currentSongId = computed(() =>
  playerStore.playMusic?.id != null ? String(playerStore.playMusic.id).trim() : ''
);

const currentSongConfig = computed(() => {
  void localConfigRevision.value;
  void playerStore.manualSourceConfigVersion;
  if (!currentSongId.value) return null;
  return SongSourceConfigManager.getConfig(currentSongId.value);
});

const hasManualOverride = computed(() => Boolean(currentSongConfig.value?.type === 'manual'));

const savedPreferenceLabel = computed(() => {
  const cfg = currentSongConfig.value;
  if (!cfg || !cfg.sources?.length) return t('player.reparse.autoMode');
  const first = cfg.sources[0];
  const rawId = first === 'lxMusic' && cfg.lxScriptId ? `lxMusic:${cfg.lxScriptId}` : first;
  return formatManualSourceLabel(rawId, settingsStore.setData);
});

const savedPreferenceMissing = computed(() => {
  const cfg = currentSongConfig.value;
  if (!cfg || !cfg.sources?.length || cfg.type !== 'manual') return false;
  const first = cfg.sources[0];
  return !isManualSourceEnabled(first, settingsStore.setData, cfg.lxScriptId).enabled;
});

const switchEligibility = computed(() => {
  void localConfigRevision.value;
  void playerStore.manualSourceConfigVersion;
  void playerStore.playMusic?.id;
  void playerStore.playMusic?.playMusicUrl;
  void playerStore.play;
  void playerStore.isPlay;
  void playerStore.userPlayIntent;
  return playerStore.getManualSourceSwitchEligibility(undefined, undefined, settingsStore.setData);
});

const availableCandidates = computed<ManualSourceOptionItem[]>(() =>
  buildManualSourceCandidateList(settingsStore.setData, currentSongConfig.value, {
    includeOfficial: true,
    onlyAvailable: true
  })
);

const showSwitchSourceControl = computed(() => Boolean(currentSongId.value));
const isSwitchingSource = computed(() => Boolean(playerStore.manualSourceSwitchState?.isSwitching));
const activeSwitchingSourceId = computed(
  () => playerStore.manualSourceSwitchState?.switchingSourceId || null
);
const isSwitchingCurrentSong = computed(
  () =>
    isSwitchingSource.value &&
    Boolean(currentSongId.value) &&
    playerStore.manualSourceSwitchState?.switchingSongId === currentSongId.value
);

const canOpenSwitcher = computed(
  () => switchEligibility.value.eligible && availableCandidates.value.length > 0
);

const switchDisabledReason = computed(() => {
  if (canOpenSwitcher.value) return '';
  if (switchEligibility.value.eligible && availableCandidates.value.length === 0) {
    return t('player.reparse.noEnabledSources');
  }
  switch (switchEligibility.value.reason) {
    case 'paused':
      return t('player.reparse.pausedHint');
    case 'offline':
      return t('player.reparse.offlineHint');
    case 'android-cache-isolation-unsupported':
      return t('player.reparse.androidUnsupportedHint');
    case 'bilibili-unsupported':
      return t('player.reparse.bilibiliNotSupported');
    case 'no-track':
      return '';
    default:
      return switchEligibility.value.message || t('player.reparse.unsupportedTrack');
  }
});

const activeFeedbackBanner = computed(() => {
  if (!currentSongId.value) return null;
  if (isSwitchingCurrentSong.value) {
    const label = formatManualSourceLabel(activeSwitchingSourceId.value, settingsStore.setData);
    return {
      className: 'bg-sky-500/10 border-sky-400/30 text-sky-200',
      text: t('player.reparse.switchingSource', { source: label })
    };
  }
  const fb = switchFeedback.value;
  if (!fb || fb.songId !== currentSongId.value) return null;
  const toneClass =
    fb.tone === 'success'
      ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
      : fb.tone === 'error'
        ? 'bg-rose-500/15 border-rose-400/35 text-rose-200'
        : fb.tone === 'warning'
          ? 'bg-amber-500/15 border-amber-400/35 text-amber-200'
          : 'bg-sky-500/10 border-sky-400/30 text-sky-200';
  return {
    className: toneClass,
    text: fb.text
  };
});

const toggleSourceSwitcher = () => {
  if (!canOpenSwitcher.value) return;
  triggerHaptic('selection');
  sourceSwitcherExpanded.value = !sourceSwitcherExpanded.value;
};

const handleSelectCandidateSource = async (item: ManualSourceOptionItem) => {
  const clickedSongId = currentSongId.value;
  if (!clickedSongId || isSwitchingSource.value || !switchEligibility.value.eligible) return;
  triggerHaptic('selection');
  const myToken = ++switchFeedbackToken;
  try {
    const result = await playerStore.reparseCurrentSong(
      item.platform,
      false,
      item.lxScriptId ? { lxScriptId: item.lxScriptId } : undefined
    );
    if (myToken !== switchFeedbackToken || currentSongId.value !== clickedSongId) {
      return;
    }
    if (result.outcome === 'switched') {
      localConfigRevision.value += 1;
      const elapsedSuffix =
        typeof result.durationMs === 'number' && result.durationMs >= 0
          ? `（${(result.durationMs / 1000).toFixed(1)}s）`
          : '';
      switchFeedback.value = {
        songId: clickedSongId,
        tone: 'success',
        text: `${t('player.reparse.switched')}${elapsedSuffix}`
      };
    } else if (result.outcome === 'failed') {
      switchFeedback.value = {
        songId: clickedSongId,
        tone: 'error',
        text: result.message || t('player.reparse.failedKeptOriginal')
      };
    } else if (result.outcome === 'unavailable') {
      switchFeedback.value = {
        songId: clickedSongId,
        tone: 'warning',
        text: result.message || t('player.reparse.unsupportedTrack')
      };
    } else {
      switchFeedback.value = null;
    }
  } catch (err) {
    if (myToken !== switchFeedbackToken || currentSongId.value !== clickedSongId) {
      return;
    }
    switchFeedback.value = {
      songId: clickedSongId,
      tone: 'error',
      text: err instanceof Error && err.message ? err.message : t('player.reparse.failedKeptOriginal')
    };
  }
};

const handleRestoreAutoSource = () => {
  const songId = currentSongId.value;
  if (!songId) return;
  triggerHaptic('selection');
  switchFeedbackToken += 1;
  const ok = playerStore.clearManualSourceOverride();
  if (!ok) return;
  localConfigRevision.value += 1;
  switchFeedback.value = {
    songId,
    tone: 'info',
    text: t('player.reparse.restoreAutoNextPlay')
  };
};

watch(
  () => playerStore.playMusic?.id,
  () => {
    switchFeedbackToken += 1;
    switchFeedback.value = null;
    sourceSwitcherExpanded.value = false;
  }
);

const audioCacheBytes = ref<number>(0);
const audioCacheMaxMb = ref<number>(
  nativeCapabilities.supportsAudioCache ? getNativeAudioCacheMaxMb() : 500
);
const refreshAudioCacheSize = () => {
  if (nativeCapabilities.supportsAudioCache) {
    audioCacheBytes.value = Number((window as any).AlgerAndroid?.getAudioCacheSize?.() || 0);
    audioCacheMaxMb.value = getNativeAudioCacheMaxMb();
  }
};
const audioCacheSizeText = computed(() => {
  const b = audioCacheBytes.value;
  if (!b || b <= 0) return '0 MB';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
});
const audioCacheMaxLabel = computed(() => formatAudioCacheLimitMb(audioCacheMaxMb.value));
const handleClearCacheInDrawer = () => {
  if (!nativeCapabilities.supportsAudioCache) return;
  const ok = Boolean((window as any).AlgerAndroid?.clearAudioCache?.());
  trackSourcePreferenceStore.clear();
  refreshAudioCacheSize();
  showBottomToast(ok ? '已清理音频缓存' : '缓存清理失败');
};

const isAndroidRuntime = computed(() => isNativeAndroidBridge() && !isIOSNativeEnv());
const diagnosticsExpanded = ref(false);
const diagnosticsLoading = ref(false);
const coordinatorDiag = ref<CoordinatorDiagnosticsSnapshot>(
  collectCoordinatorDiagnosticsSnapshot(playbackSourceCoordinator)
);
const nativeDiag = ref<NativePlaybackDiagnostics | null>(null);
let diagnosticsFetchToken = 0;

const refreshPlaybackDiagnostics = async () => {
  coordinatorDiag.value = collectCoordinatorDiagnosticsSnapshot(playbackSourceCoordinator);
  if (!isAndroidRuntime.value) {
    nativeDiag.value = null;
    return;
  }
  const myToken = ++diagnosticsFetchToken;
  diagnosticsLoading.value = true;
  try {
    const result = await fetchAndroidPlaybackDiagnostics(
      (path, opts) => requestMusic.get(path, opts),
      2000
    );
    if (myToken === diagnosticsFetchToken) {
      nativeDiag.value = result;
    }
  } finally {
    if (myToken === diagnosticsFetchToken) {
      diagnosticsLoading.value = false;
    }
  }
};

const toggleDiagnosticsPanel = () => {
  triggerHaptic('selection');
  diagnosticsExpanded.value = !diagnosticsExpanded.value;
  if (diagnosticsExpanded.value) {
    void refreshPlaybackDiagnostics();
  }
};

const diagnosticsCollapsedSubtitle = computed(() => {
  const c = coordinatorDiag.value;
  if (c.sampleCount > 0 && c.p50StartMs !== null) {
    return `近 ${c.sampleCount} 次点播，${c.playingCount} 次就绪 · 中位数 ${c.p50StartMs}ms`;
  }
  if (c.sampleCount > 0) return `近 ${c.sampleCount} 次点播均未就绪，查看原因`;
  return '查看匿名切歌耗时与音源冷却状态（不含歌名与链接）';
});

const diagnosticsSourcePills = computed(() => {
  const n = nativeDiag.value;
  if (!n) return [];
  return DIAGNOSTIC_SOURCE_KEYS.map((key) => ({
    key,
    label: DIAGNOSTIC_SOURCE_LABELS[key],
    coolingDown: Boolean(n.sources[key]?.coolingDown)
  }));
});

const diagnosticsHighlightChips = computed(() => {
  const chips: string[] = [];
  const cc = coordinatorDiag.value.counters;
  if (cc.earlyPrefetchHits > 0) chips.push(`早查命中 ${cc.earlyPrefetchWins}/${cc.earlyPrefetchHits}`);
  if (cc.exhaustedPrefetchHits > 0) {
    chips.push(`耗尽预取 ${cc.exhaustedPrefetchWins}/${cc.exhaustedPrefetchHits}`);
  }
  if (cc.pendingStartTakeovers > 0) chips.push(`卡顿接管 ${cc.pendingStartTakeovers}`);
  if (cc.earlyOfficialPendingTakeovers > 0) {
    chips.push(`官源早接管 ${cc.earlyOfficialPendingTakeoverWins}/${cc.earlyOfficialPendingTakeovers}`);
  }
  const nc = nativeDiag.value?.counters;
  if (nc) {
    if (nc.prefetchHandoffHit > 0) chips.push(`预取接力 ${nc.prefetchHandoffHit}`);
    if (nc.exhaustedPyncmdHit > 0) chips.push(`预取兜底 ${nc.exhaustedPyncmdHit}`);
    if (nc.prefetchForegroundYield > 0) chips.push(`后台让路 ${nc.prefetchForegroundYield}`);
    if (nc.kuwoCooledTailWin > 0) chips.push(`酷我尾延胜 ${nc.kuwoCooledTailWin}`);
  }
  return chips;
});

const handleCopyDiagnosticsSummary = async () => {
  triggerHaptic('selection');
  coordinatorDiag.value = collectCoordinatorDiagnosticsSnapshot(playbackSourceCoordinator);
  const text = formatSanitizedDiagnosticsReport({
    platform: isAndroidRuntime.value ? 'android' : isIOSNativeEnv() ? 'ios' : 'web',
    coordinator: coordinatorDiag.value,
    native: nativeDiag.value
  });
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showBottomToast('已复制脱敏诊断摘要');
      return;
    }
  } catch {
    // fallback below
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    showBottomToast(ok ? '已复制脱敏诊断摘要' : '复制失败，请稍后重试');
  } catch {
    showBottomToast('复制失败，请稍后重试');
  }
};

const showEqModal = ref(false);
const eqEnabled = ref<boolean>(nativeCapabilities.supportsEq ? audioService.isEQEnabled() : false);
const openEqModal = () => {
  if (!nativeCapabilities.supportsEq) return;
  eqEnabled.value = audioService.isEQEnabled();
  showEqModal.value = true;
};
const closeEqModal = () => {
  eqEnabled.value = nativeCapabilities.supportsEq ? audioService.isEQEnabled() : false;
  showEqModal.value = false;
};
const floatingLyricOn = ref<boolean>(
  nativeCapabilities.supportsFloatingLyric
    ? Boolean((window as any).AlgerAndroid?.isFloatingLyricEnabled?.())
    : false
);
const floatingLyricHideInLandscape = ref<boolean>(
  nativeCapabilities.supportsFloatingLyric ? getFloatingLyricHideInLandscape() : false
);

const handleToggleFloatingLyricHideInLandscape = (val: boolean) => {
  if (!nativeCapabilities.supportsFloatingLyric) return;
  triggerHaptic('selection');
  floatingLyricHideInLandscape.value = setFloatingLyricHideInLandscape(val);
};

const handleFloatingLyricLandscapeSettingChanged = (_: any, payload: any) => {
  floatingLyricHideInLandscape.value = Boolean(payload?.enabled);
};

const toggleAndroidFloatingLyric = () => {
  if (!nativeCapabilities.supportsFloatingLyric) return;
  floatingLyricOn.value = Boolean(
    (window as any).AlgerAndroid?.setFloatingLyricEnabled?.(!floatingLyricOn.value)
  );
};

const handleFloatingLyricStateChanged = (_: any, payload: any) => {
  floatingLyricOn.value = Boolean(payload?.enabled);
};

const handleFloatingLyricClosed = () => {
  floatingLyricOn.value = false;
};

const handleDownloadCurrent = async () => {
  const song = playerStore.playMusic;
  if (song && song.id) {
    await downloadMusic(song);
  }
};

// Props & Emits
const props = defineProps<{
  visible: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
}>();

watch(
  () => props.visible,
  (val) => {
    if (val) {
      eqEnabled.value = nativeCapabilities.supportsEq ? audioService.isEQEnabled() : false;
      coordinatorDiag.value = collectCoordinatorDiagnosticsSnapshot(playbackSourceCoordinator);
      refreshAudioCacheSize();
      if (nativeCapabilities.supportsFloatingLyric) {
        floatingLyricOn.value = Boolean((window as any).AlgerAndroid?.isFloatingLyricEnabled?.());
        floatingLyricHideInLandscape.value = getFloatingLyricHideInLandscape();
      }
    } else {
      showEqModal.value = false;
      sourceSwitcherExpanded.value = false;
      diagnosticsExpanded.value = false;
      diagnosticsFetchToken += 1;
      diagnosticsLoading.value = false;
    }
  }
);

// 播放速度选项
const speedOptions = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];

// 自定义时间
const customMinutes = ref<number | string>(30);

// 定时器相关
const refreshTrigger = ref(0);
let timerInterval: number | null = null;

const hasTimerActive = computed(() => playerStore.hasSleepTimerActive);

const timerStatusText = computed(() => {
  if (sleepTimer.value.type === 'time') return t('player.sleepTimer.timeMode');
  if (sleepTimer.value.type === 'songs') return t('player.sleepTimer.songsMode');
  if (sleepTimer.value.type === 'end') return t('player.sleepTimer.afterPlaylist');
  return '';
});

const timerDisplayText = computed(() => {
  void refreshTrigger.value;

  if (sleepTimer.value.type === 'time' && sleepTimer.value.endTime) {
    const remaining = Math.max(0, sleepTimer.value.endTime - Date.now());
    const totalSeconds = Math.floor(remaining / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  if (sleepTimer.value.type === 'songs') {
    return t('player.sleepTimer.songsRemaining', { count: sleepTimer.value.remainingSongs || 0 });
  }

  if (sleepTimer.value.type === 'end') {
    return t('player.sleepTimer.afterPlaylist');
  }

  return '';
});

// 方法
const close = () => {
  emit('update:visible', false);
};

const setSpeed = (speed: number) => {
  playerStore.setPlaybackRate(speed);
};

const setTimeTimer = (minutes: number) => {
  playerStore.setSleepTimerByTime(minutes);
};

const setCustomTimeTimer = () => {
  const minutes =
    typeof customMinutes.value === 'number'
      ? customMinutes.value
      : parseInt(String(customMinutes.value) || '0', 10);
  if (minutes >= 1) {
    playerStore.setSleepTimerByTime(minutes);
    customMinutes.value = 30;
  }
};

const increaseMinutes = () => {
  const current = Number(customMinutes.value) || 0;
  customMinutes.value = Math.min(300, current + 1);
};

const decreaseMinutes = () => {
  const current = Number(customMinutes.value) || 0;
  customMinutes.value = Math.max(1, current - 1);
};

const handleMinutesInput = (e: Event) => {
  const input = e.target as HTMLInputElement;
  const value = input.value.replace(/[^0-9]/g, '');
  if (value) {
    customMinutes.value = Math.min(300, Math.max(1, parseInt(value, 10)));
  } else {
    customMinutes.value = '';
  }
};

const setSongsTimer = (songs: number) => {
  playerStore.setSleepTimerBySongs(songs);
};

const setPlaylistEndTimer = () => {
  playerStore.setSleepTimerAtPlaylistEnd();
};

const cancelTimer = () => {
  playerStore.clearSleepTimer();
};

// 定时刷新倒计时
const startTimerUpdate = () => {
  if (timerInterval) return;
  timerInterval = window.setInterval(() => {
    refreshTrigger.value = Date.now();
  }, 500);
};

const stopTimerUpdate = () => {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
};

watch(
  () => [hasTimerActive.value, sleepTimer.value.type],
  ([active, type]) => {
    if (active && type === 'time') {
      startTimerUpdate();
    } else {
      stopTimerUpdate();
    }
  },
  { immediate: true }
);

let unregisterBack: (() => void) | null = null;

onMounted(() => {
  if (hasTimerActive.value && sleepTimer.value.type === 'time') {
    startTimerUpdate();
  }
  if (nativeCapabilities.supportsFloatingLyric) {
    onAndroidEvent('floating-lyric-state-changed', handleFloatingLyricStateChanged);
    onAndroidEvent('floating-lyric-closed', handleFloatingLyricClosed);
    onAndroidEvent(
      'floating-lyric-landscape-setting-changed',
      handleFloatingLyricLandscapeSettingChanged
    );
  }
  unregisterBack = registerAndroidBackHandler(() => {
    if (showEqModal.value) {
      closeEqModal();
      return true;
    }
    if (props.visible) {
      close();
      return true;
    }
    return false;
  }, 100);
});

onUnmounted(() => {
  stopTimerUpdate();
  if (nativeCapabilities.supportsFloatingLyric) {
    offAndroidEvent('floating-lyric-state-changed', handleFloatingLyricStateChanged);
    offAndroidEvent('floating-lyric-closed', handleFloatingLyricClosed);
    offAndroidEvent(
      'floating-lyric-landscape-setting-changed',
      handleFloatingLyricLandscapeSettingChanged
    );
  }
  unregisterBack?.();
  unregisterBack = null;
});
</script>

<style scoped>
/* 弹窗动画 */
.settings-drawer-enter-active,
.settings-drawer-leave-active {
  transition: opacity 0.3s ease;
}

.settings-drawer-enter-active > div:last-child,
.settings-drawer-leave-active > div:last-child {
  transition: transform 0.3s cubic-bezier(0.32, 0.72, 0, 1);
}

.settings-drawer-enter-from,
.settings-drawer-leave-to {
  opacity: 0;
}

.settings-drawer-enter-from > div:last-child,
.settings-drawer-leave-to > div:last-child {
  transform: translateY(100%);
}
</style>
