<template>
  <div class="space-y-4">
    <!-- ==================== -1.5 待确认自建同步主机横幅 ==================== -->
    <div
      v-if="cloudSyncStore.hasPendingSyncHostConfirm && cloudSyncStore.pendingSyncHostConfirm"
      class="rounded-[20px] p-4 bg-violet-50/90 dark:bg-violet-500/10 border border-violet-200/90 dark:border-violet-400/25 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-shield-keyhole-line text-lg text-violet-600 dark:text-violet-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-violet-900 dark:text-violet-200">
            待确认 · 需要确认自建同步服务器主机
          </div>
          <div class="text-xs text-violet-800/85 dark:text-violet-200/85 leading-relaxed break-all">
            检测到未授权的自定义同步主机：{{ cloudSyncStore.pendingSyncHostConfirm.hosts.join('、') }}。静默同步已跳过弹窗并暂停请求，确认可信后才会放行连接。
          </div>
        </div>
      </div>
      <s-btn variant="primary" :disabled="cloudSyncStore.syncing" @click="handleConfirmPendingSyncHost">
        确认并放行
      </s-btn>
    </div>

    <div
      v-if="cloudSyncStore.pendingMigrationCode || cloudSyncStore.lastMigrationNewCode"
      class="rounded-[20px] p-4 bg-sky-50/95 dark:bg-sky-500/10 border border-sky-200/90 dark:border-sky-400/30 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-key-2-line text-lg text-sky-600 dark:text-sky-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-sky-900 dark:text-sky-200">
            {{
              cloudSyncStore.hasMismatchedPendingMigration && cloudSyncStore.isQuickSyncConfigured
                ? '检测到其他口令遗留的 80 位新口令（未与当前口令绑定）'
                : cloudSyncStore.hasPendingMigration
                  ? '待完成的 80 位升级新口令 · 请先复制妥善保存'
                  : '本次升级生成的 80 位新口令'
            }}
          </div>
          <div class="text-xs font-mono font-bold text-sky-950 dark:text-sky-100 break-all select-all">
            {{ cloudSyncStore.pendingMigrationCode || cloudSyncStore.lastMigrationNewCode }}
          </div>
          <div class="text-[11px] text-sky-800/85 dark:text-sky-200/85 leading-relaxed">
            {{
              cloudSyncStore.hasMismatchedPendingMigration && cloudSyncStore.isQuickSyncConfigured
                ? '该待迁移口令归属于此前另一组旧口令（或缺少来源绑定信息），不会复用也不会被当前口令覆盖。可先切回原旧口令继续升级，或复制/恢复后再手动清除。'
                : cloudSyncStore.hasPendingMigration
                  ? '该新口令已与当前口令同等安全保存，重试或重启后会复用此口令继续完成迁移。'
                  : '请复制保存此新口令，再点击「立即同步」或在其他设备恢复。'
            }}
          </div>
        </div>
      </div>
      <div class="flex items-center gap-2 flex-shrink-0">
        <s-btn
          @click="handleCopySpecificSyncCode(cloudSyncStore.pendingMigrationCode || cloudSyncStore.lastMigrationNewCode)"
        >
          复制新口令
        </s-btn>
        <s-btn
          v-if="cloudSyncStore.hasPendingMigration && cloudSyncStore.pendingMigrationMatchesCurrentCode && cloudSyncStore.isQuickSyncConfigured"
          variant="primary"
          :disabled="cloudSyncStore.syncing"
          @click="handleResumePendingMigration"
        >
          继续完成升级
        </s-btn>
        <template v-else-if="cloudSyncStore.hasPendingMigration">
          <s-btn
            variant="primary"
            :disabled="cloudSyncStore.syncing"
            @click="handleRestorePendingCodeDirectly"
          >
            用此新口令恢复
          </s-btn>
          <button
            type="button"
            class="text-xs text-rose-600 dark:text-rose-300 font-semibold hover:opacity-80"
            @click="openClearPendingModal(!cloudSyncStore.isQuickSyncConfigured || cloudSyncStore.pendingMigrationMatchesCurrentCode)"
          >
            清除
          </button>
        </template>
        <button
          v-else
          type="button"
          class="text-xs text-sky-700 dark:text-sky-300 font-semibold hover:opacity-80"
          @click="cloudSyncStore.dismissMigrationNewCode()"
        >
          知道了
        </button>
      </div>
    </div>

    <!-- ==================== -1.2 旧口令已迁移停止上传 / 兼容模式安全升级提示 ==================== -->
    <div
      v-if="cloudSyncStore.migratedOldCodeDetected"
      class="rounded-[20px] p-4 bg-rose-50/95 dark:bg-rose-500/10 border border-rose-200/90 dark:border-rose-400/30 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-error-warning-line text-lg text-rose-600 dark:text-rose-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-rose-900 dark:text-rose-200">
            {{
              cloudSyncStore.hasPendingMigration && cloudSyncStore.pendingMigrationMatchesCurrentCode
                ? '检测到待完成的口令升级 · 已暂停旧口令上传'
                : '旧口令已迁移 · 已停止上传写入'
            }}
          </div>
          <div class="text-xs text-rose-800/90 dark:text-rose-200/85 leading-relaxed">
            {{
              cloudSyncStore.hasPendingMigration && cloudSyncStore.pendingMigrationMatchesCurrentCode
                ? '当前设备保存着待迁移的 80 位新口令，已暂停旧口令上传。请先点击右侧「继续完成升级」校验云端并切换至新口令，切勿直接退出。'
                : '云端检测到当前旧口令记录已安全迁移为新的 80 位高强度口令。为防止旧版覆盖，本设备已停止自动与手动上传；请点击右侧按钮退出当前旧口令，并输入或扫码导入迁移后的新口令。'
            }}
          </div>
        </div>
      </div>
      <s-btn
        v-if="cloudSyncStore.hasPendingMigration && cloudSyncStore.pendingMigrationMatchesCurrentCode"
        variant="primary"
        :disabled="cloudSyncStore.syncing"
        @click="handleResumePendingMigration"
      >
        继续完成升级
      </s-btn>
      <s-btn v-else variant="primary" @click="handleDisconnectQuickSync">
        退出旧口令并改用新口令
      </s-btn>
    </div>

    <div
      v-else-if="cloudSyncStore.needsSecurityMigration && cloudSyncStore.isQuickSyncConfigured && config.provider === 'quick'"
      class="rounded-[20px] p-4 bg-amber-50/95 dark:bg-amber-500/10 border border-amber-200/90 dark:border-amber-400/30 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-shield-flash-line text-lg text-amber-600 dark:text-amber-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-amber-900 dark:text-amber-200">
            当前仍在使用旧版兼容口令 · 建议升级至 80 位高强度 v3 口令
          </div>
          <div class="text-xs text-amber-800/90 dark:text-amber-200/85 leading-relaxed">
            旧版同步 ID 基于单次 SHA-256（兼容模式下写回仍保持 v2 格式），云端旧记录仍在时旧口令仍存在被穷举风险。点击一键升级将系统随机生成 80 位新口令（PBKDF2 60 万轮 + HKDF），并在回读确认后把旧记录原子覆盖为不含用户数据的“已迁移”空标记。
          </div>
        </div>
      </div>
      <s-btn
        variant="primary"
        :disabled="cloudSyncStore.syncing"
        @click="handleUpgradeQuickSyncToV3"
      >
        一键升级至高强度新口令
      </s-btn>
    </div>

    <!-- ==================== -1. 待确认批量删除横幅 / 撤销删除 / 历史精简提示 ==================== -->
    <div
      v-if="cloudSyncStore.pendingRemoteDeletion"
      class="rounded-[20px] p-4 bg-violet-50/90 dark:bg-violet-500/10 border border-violet-200/90 dark:border-violet-400/25 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-shield-check-line text-lg text-violet-600 dark:text-violet-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-violet-900 dark:text-violet-200">
            待确认 · {{ cloudSyncStore.pendingRemoteDeletion.remoteDeviceName }} 请求删除 {{ cloudSyncStore.pendingRemoteDeletion.diff.totalDeleted }} 项数据
          </div>
          <div class="text-xs text-violet-800/85 dark:text-violet-200/85 leading-relaxed">
            为防止误删，同步已暂停应用删除；点击「查看并处理」决定保留或同意删除。
          </div>
        </div>
      </div>
      <s-btn variant="primary" @click="cloudSyncStore.openPendingRemoteDeletionModal()">
        查看并处理
      </s-btn>
    </div>

    <div
      v-if="cloudSyncStore.lastDeletionUndo"
      class="rounded-[20px] p-3.5 bg-emerald-50/90 dark:bg-emerald-500/10 border border-emerald-200/90 dark:border-emerald-400/25 shadow-sm flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-center gap-2 min-w-0 flex-1 text-xs text-emerald-900 dark:text-emerald-200">
        <i class="ri-checkbox-circle-line text-base text-emerald-600 dark:text-emerald-300 flex-shrink-0"></i>
        <span>
          已同意删除 {{ cloudSyncStore.lastDeletionUndo.deletedCount }} 项同步数据（{{ cloudSyncStore.lastDeletionUndo.summary }}），如有误删可立即撤销
        </span>
      </div>
      <div class="flex items-center gap-2 flex-shrink-0">
        <s-btn :disabled="cloudSyncStore.syncing" @click="handleUndoApprovedDeletion">
          撤销删除
        </s-btn>
        <button
          type="button"
          class="text-xs text-emerald-700/80 dark:text-emerald-300/80 hover:opacity-80"
          @click="cloudSyncStore.dismissDeletionUndo()"
        >
          忽略
        </button>
      </div>
    </div>

    <div
      v-if="cloudSyncStore.lastHistoryTrimNotice"
      class="rounded-[20px] p-3.5 bg-sky-50/90 dark:bg-sky-500/10 border border-sky-200/90 dark:border-sky-400/25 shadow-sm flex items-start justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2 min-w-0 flex-1 text-xs text-sky-900 dark:text-sky-200 leading-relaxed">
        <i class="ri-information-line text-base text-sky-600 dark:text-sky-300 mt-0.5 flex-shrink-0"></i>
        <span>
          播放历史因超出云端 480KB 单条体积上限，已精简上传最近 {{ cloudSyncStore.lastHistoryTrimNotice.keptCount }} 首（原 {{ cloudSyncStore.lastHistoryTrimNotice.originalCount }} 首，约 {{ cloudSyncStore.lastHistoryTrimNotice.droppedCount }} 首较早记录未上传云端）；本机完整历史已保留。
        </span>
      </div>
      <button
        type="button"
        class="text-xs text-sky-700 dark:text-sky-300 font-semibold hover:opacity-80 flex-shrink-0"
        @click="cloudSyncStore.dismissHistoryTrimNotice()"
      >
        知道了
      </button>
    </div>

    <!-- ==================== 0. 自动同步状态提示横幅（等待联网 / 最近失败） ==================== -->
    <div
      v-if="cloudSyncStore.isWaitingForNetwork"
      class="rounded-[20px] p-4 bg-amber-50/90 dark:bg-amber-500/10 border border-amber-200/90 dark:border-amber-400/25 shadow-sm flex items-start justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2.5 min-w-0 flex-1">
        <i class="ri-wifi-off-line text-lg text-amber-600 dark:text-amber-300 mt-0.5 flex-shrink-0"></i>
        <div class="min-w-0 space-y-1">
          <div class="text-sm font-extrabold text-amber-900 dark:text-amber-200">
            等待联网
          </div>
          <div class="text-xs text-amber-800/90 dark:text-amber-200/85 leading-relaxed">
            当前处于离线状态，网络恢复后将自动同步（等待联网不计为同步失败）
          </div>
          <div class="text-[11px] text-amber-800/75 dark:text-amber-300/75">
            上次成功时间：{{ formattedLastSuccessTime }}
          </div>
        </div>
      </div>
    </div>

    <div
      v-else-if="cloudSyncStore.lastFailureAt > 0"
      class="rounded-[20px] p-4 bg-rose-50/90 dark:bg-rose-500/10 border border-rose-200/90 dark:border-rose-400/25 shadow-sm space-y-2.5"
    >
      <div class="flex items-start justify-between gap-3 flex-wrap">
        <div class="flex items-start gap-2.5 min-w-0 flex-1">
          <i class="ri-error-warning-fill text-lg text-rose-600 dark:text-rose-300 mt-0.5 flex-shrink-0"></i>
          <div class="min-w-0 space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-sm font-extrabold text-rose-900 dark:text-rose-200">
                同步失败 · {{ cloudSyncStore.lastFailureTitle || '同步异常' }}
              </span>
              <span
                v-if="cloudSyncStore.consecutiveFailures > 1"
                class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-500/25 dark:text-rose-200"
              >
                连续失败 {{ cloudSyncStore.consecutiveFailures }} 次
              </span>
            </div>
            <div class="text-xs text-rose-800/90 dark:text-rose-200/90 leading-relaxed break-words">
              原因：{{ cloudSyncStore.lastFailureReason || '同步请求未完成' }}
            </div>
            <div
              v-if="cloudSyncStore.lastFailureActionHint"
              class="text-xs text-rose-900 dark:text-rose-100 font-semibold leading-relaxed break-words"
            >
              下一步操作：{{ cloudSyncStore.lastFailureActionHint }}
            </div>
            <div class="text-[11px] text-rose-700/80 dark:text-rose-300/80 flex items-center gap-3 flex-wrap">
              <span>失败时间：{{ formatConflictTime(cloudSyncStore.lastFailureAt) }}</span>
              <span>上次成功时间：{{ formattedLastSuccessTime }}</span>
            </div>
            <div v-if="cloudSyncStore.lastFailureRaw" class="pt-0.5">
              <button
                type="button"
                class="text-[11px] font-semibold text-rose-700 dark:text-rose-300 underline decoration-dotted hover:opacity-80"
                @click="showFailureRawDetail = !showFailureRawDetail"
              >
                {{ showFailureRawDetail ? '收起原始错误信息' : '查看原始错误信息' }}
              </button>
              <pre
                v-if="showFailureRawDetail"
                class="mt-1.5 p-2 rounded-xl bg-white/80 dark:bg-black/30 border border-rose-200/70 dark:border-rose-400/20 text-[10px] font-mono text-rose-800 dark:text-rose-200 whitespace-pre-wrap break-all"
              >{{ cloudSyncStore.lastFailureRaw }}</pre>
            </div>
          </div>
        </div>
        <s-btn
          variant="primary"
          :disabled="cloudSyncStore.syncing || cloudSyncStore.previewing"
          @click="handleRetrySync"
        >
          <i
            class="mr-1"
            :class="cloudSyncStore.syncing ? 'ri-loader-4-line animate-spin' : 'ri-refresh-line'"
          ></i>
          {{ cloudSyncStore.syncing ? '正在同步中...' : '立即重试' }}
        </s-btn>
      </div>
    </div>

    <!-- 单次操作详细诊断提示（如连接测试失败、口令校验/解密失败） -->
    <div
      v-if="
        latestActionError &&
        (cloudSyncStore.lastFailureAt === 0 || latestActionError.rawDetail !== cloudSyncStore.lastFailureRaw)
      "
      class="rounded-[20px] p-4 bg-rose-50/85 dark:bg-rose-500/10 border border-rose-200/90 dark:border-rose-400/25 shadow-sm space-y-1.5"
    >
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-extrabold text-rose-900 dark:text-rose-200">
          操作未完成 · {{ latestActionError.title }}
        </span>
        <button
          type="button"
          class="text-[11px] text-rose-600 dark:text-rose-300 hover:opacity-80"
          @click="latestActionError = null"
        >
          关闭
        </button>
      </div>
      <div class="text-xs text-rose-800/90 dark:text-rose-200/90">
        原因：{{ latestActionError.reason }}
      </div>
      <div class="text-xs text-rose-900 dark:text-rose-100 font-semibold">
        下一步操作：{{ latestActionError.actionHint }}
      </div>
      <div v-if="latestActionError.rawDetail">
        <button
          type="button"
          class="text-[11px] font-semibold text-rose-700 dark:text-rose-300 underline decoration-dotted"
          @click="showActionRawDetail = !showActionRawDetail"
        >
          {{ showActionRawDetail ? '收起原始错误信息' : '查看原始错误信息' }}
        </button>
        <pre
          v-if="showActionRawDetail"
          class="mt-1.5 p-2 rounded-xl bg-white/80 dark:bg-black/30 border border-rose-200/70 dark:border-rose-400/20 text-[10px] font-mono text-rose-800 dark:text-rose-200 whitespace-pre-wrap break-all"
        >{{ latestActionError.rawDetail }}</pre>
      </div>
    </div>

    <!-- ==================== 1. 主推小白入口：一键专属同步口令 ==================== -->
    <div
      v-if="showCommonSections"
      class="relative overflow-hidden rounded-[22px] p-5 bg-gradient-to-br from-sky-500 via-blue-600 to-indigo-600 text-white shadow-lg shadow-sky-600/20"
    >
      <div class="relative z-10 flex flex-col gap-4">
        <!-- 标题与状态 -->
        <div class="flex items-start justify-between gap-3">
          <div>
            <div class="flex items-center gap-2">
              <i class="ri-sparkling-2-fill text-xl text-amber-300"></i>
              <span class="text-base font-extrabold tracking-tight">一键口令云同步</span>
            </div>
            <p class="text-xs text-white/85 mt-1 leading-relaxed">
              无需注册账号、不用网易云 Cookie；一个专属口令，安卓 / 苹果 / 网页版 3 秒同步全部记录
            </p>
          </div>
          <span
            class="px-2.5 py-1 rounded-full text-[11px] font-bold flex-shrink-0"
            :class="quickSyncStatusPillClass"
          >
            {{ quickSyncStatusPillText }}
          </span>
        </div>

        <!-- 上次同步时间与当前设备名称（可编辑） -->
        <div
          class="rounded-2xl bg-white/15 backdrop-blur-md px-3.5 py-2.5 flex items-center justify-between gap-2 flex-wrap"
        >
          <div class="flex items-center gap-2 min-w-0 flex-1">
            <i class="ri-smartphone-line text-sm text-amber-200 flex-shrink-0"></i>
            <template v-if="editingDeviceName">
              <input
                v-model="deviceNameDraft"
                type="text"
                maxlength="32"
                placeholder="输入设备名称（如 我的 iPhone）"
                class="flex-1 min-w-[120px] h-7 px-2.5 rounded-lg bg-white/20 border border-white/35 text-xs text-white placeholder-white/60 focus:outline-none"
                @keyup.enter="saveDeviceNameEdit"
              />
              <button
                type="button"
                class="px-2.5 py-1 rounded-full bg-white text-blue-700 text-[11px] font-bold flex-shrink-0"
                @click="saveDeviceNameEdit"
              >
                保存
              </button>
              <button
                type="button"
                class="px-2 py-1 rounded-full bg-white/15 text-white text-[11px] flex-shrink-0"
                @click="editingDeviceName = false"
              >
                取消
              </button>
            </template>
            <template v-else>
              <span class="text-xs font-semibold truncate">
                当前设备：{{ cloudSyncStore.effectiveDeviceName }}
              </span>
              <button
                type="button"
                class="px-2 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-[10px] font-bold text-white flex-shrink-0"
                @click="startEditDeviceName"
              >
                <i class="ri-edit-line mr-0.5"></i>修改
              </button>
            </template>
          </div>
          <div class="text-[11px] text-white/90 flex-shrink-0 font-medium">
            {{ relativeLastSyncLabel }}
          </div>
        </div>

        <!-- 本地数据概览 -->
        <div class="grid grid-cols-3 gap-2">
          <div class="rounded-2xl bg-white/15 backdrop-blur-md px-3 py-2.5">
            <div class="text-[11px] text-white/75">播放历史</div>
            <div class="text-base font-extrabold mt-0.5">
              {{ playHistoryStore.musicHistory.length }}
              <span class="text-xs font-normal">首</span>
            </div>
          </div>
          <div class="rounded-2xl bg-white/15 backdrop-blur-md px-3 py-2.5">
            <div class="text-[11px] text-white/75">我喜欢</div>
            <div class="text-base font-extrabold mt-0.5">
              {{ favoriteStore.favoriteList.length }}
              <span class="text-xs font-normal">首</span>
            </div>
          </div>
          <div class="rounded-2xl bg-white/15 backdrop-blur-md px-3 py-2.5">
            <div class="text-[11px] text-white/75">听歌时长</div>
            <div class="text-base font-extrabold mt-0.5 truncate">
              {{ formatDurationCompact(listeningStatsStore.stats.totalSeconds) }}
            </div>
          </div>
        </div>

        <!-- 状态 A：已开启口令云同步 -->
        <template v-if="cloudSyncStore.isQuickSyncConfigured && config.provider === 'quick'">
          <div
            class="rounded-2xl bg-black/20 backdrop-blur-md border border-white/20 p-3.5 space-y-2.5"
          >
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <span class="text-[11px] text-white/80 font-semibold">我的专属同步口令</span>
              <div class="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  class="text-[11px] text-white/85 hover:text-white flex items-center gap-0.5"
                  @click="showSyncCode = !showSyncCode"
                >
                  <i :class="showSyncCode ? 'ri-eye-off-line' : 'ri-eye-line'"></i>
                  {{ showSyncCode ? '隐藏' : '显示' }}
                </button>
                <button
                  type="button"
                  class="px-2.5 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-[11px] font-bold text-white transition-colors"
                  @click="toggleSyncQrDisplay"
                >
                  <i class="ri-qr-code-line mr-0.5"></i>{{ showSyncQr ? '隐藏二维码' : '显示二维码' }}
                </button>
                <button
                  type="button"
                  class="px-2.5 py-0.5 rounded-full bg-white/20 hover:bg-white/30 text-[11px] font-bold text-white transition-colors"
                  @click="handleCopySyncCode"
                >
                  <i class="ri-file-copy-line mr-0.5"></i>复制口令
                </button>
              </div>
            </div>

            <div class="font-mono text-lg font-extrabold tracking-widest select-all">
              {{ showSyncCode ? config.quick.syncCode : maskCode(config.quick.syncCode) }}
            </div>

            <div
              v-if="showSyncQr && syncQrDataUrl"
              class="rounded-2xl bg-white p-3.5 text-center space-y-2 shadow-inner"
            >
              <img
                :src="syncQrDataUrl"
                alt="同步口令本地二维码"
                class="w-44 h-44 mx-auto rounded-lg"
              />
              <div class="text-[11px] font-bold text-rose-600 flex items-center justify-center gap-1">
                <i class="ri-shield-user-line"></i>
                <span>二维码等同于口令，请勿截图分享</span>
              </div>
              <div class="text-[10px] text-slate-500">
                仅在本地离线生成（XPNW-SYNC:v1 格式），离开页面自动隐藏
              </div>
            </div>

            <div class="text-[11px] text-white/75 flex items-center gap-1">
              <i class="ri-lock-2-line text-emerald-300"></i>
              <span>端到端 AES-256 加密 · 换手机后输入此口令即可 3 秒恢复</span>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="text-xs text-white/90 truncate max-w-full flex items-center gap-1.5">
              <i class="ri-time-line text-amber-200"></i>
              <span>{{ relativeLastSyncLabel }}</span>
              <span
                v-if="cloudSyncStore.lastSyncAt && cloudSyncStore.lastSyncedRevision > 0"
                class="px-1.5 py-0.5 rounded bg-white/15 font-mono text-[10px]"
              >
                v{{ cloudSyncStore.lastSyncedRevision }}
              </span>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="px-3 py-2 rounded-full text-xs font-bold bg-white/15 hover:bg-white/25 text-white transition-colors"
                @click="handleDisconnectQuickSync"
              >
                更换/退出
              </button>
              <button
                type="button"
                :disabled="cloudSyncStore.syncing || cloudSyncStore.previewing"
                class="px-4 py-2 rounded-full text-xs font-extrabold bg-white text-blue-700 hover:bg-sky-50 transition-all active:scale-95 flex items-center gap-1.5 shadow-md"
                @click="handleSyncNow"
              >
                <i
                  class="text-sm"
                  :class="
                    cloudSyncStore.syncing || cloudSyncStore.previewing
                      ? 'ri-loader-4-line animate-spin'
                      : 'ri-refresh-line'
                  "
                ></i>
                {{
                  cloudSyncStore.previewing
                    ? '检查差异中...'
                    : cloudSyncStore.syncing
                      ? '同步中...'
                      : '立即同步'
                }}
              </button>
            </div>
          </div>
        </template>

        <!-- 状态 B：尚未开启口令云同步（极简小白两步引导） -->
        <template v-else>
          <!-- 一键生成 -->
          <button
            type="button"
            :disabled="cloudSyncStore.syncing"
            class="w-full py-3 px-4 rounded-2xl bg-white text-blue-700 hover:bg-sky-50 font-extrabold text-sm shadow-md active:scale-[0.98] transition-all flex items-center justify-center gap-2"
            @click="handleOneTapGenerate"
          >
            <i
              class="text-base"
              :class="
                cloudSyncStore.syncing ? 'ri-loader-4-line animate-spin' : 'ri-magic-line'
              "
            ></i>
            <span>{{
              cloudSyncStore.syncing ? '正在创建并同步...' : '一键生成我的同步口令并开启'
            }}</span>
          </button>

          <!-- 已有口令恢复 -->
          <div class="space-y-2">
            <div class="text-[11px] text-white/80 text-center">
              ── 已有口令？在新设备输入即可 3 秒找回全部数据 ──
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <input
                v-model="inputSyncCode"
                type="text"
                placeholder="输入或粘贴同步口令"
                class="flex-1 min-w-[140px] h-10 px-3.5 rounded-xl bg-white/15 border border-white/25 text-white placeholder-white/60 text-xs font-mono tracking-wider focus:outline-none focus:bg-white/20"
                @keyup.enter="handleRestoreByCode"
              />
              <button
                type="button"
                :disabled="cloudSyncStore.syncing"
                class="h-10 px-3 rounded-xl bg-white/20 hover:bg-white/30 disabled:opacity-50 text-white font-bold text-xs flex-shrink-0 active:scale-95 transition-all flex items-center gap-1"
                @click="handleStartQrScan"
              >
                <i class="ri-qr-scan-2-line text-sm"></i>
                <span>扫码导入</span>
              </button>
              <button
                type="button"
                :disabled="cloudSyncStore.syncing || !inputSyncCode.trim()"
                class="h-10 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-50 text-slate-900 font-extrabold text-xs flex-shrink-0 active:scale-95 transition-all"
                @click="handleRestoreByCode"
              >
                立即恢复
              </button>
            </div>
          </div>

          <!-- 如果尚未内置 Supabase 节点，给部署者提示一步直达配置 -->
          <div
            v-if="!cloudSyncStore.hasQuickSyncEndpoint"
            class="rounded-xl px-3 py-2 bg-amber-400/20 border border-amber-200/40 text-[11px] text-amber-50 flex items-center justify-between gap-2"
          >
            <span>当前版本尚未绑定默认免费云节点，可在下方「高级设置」填入 Supabase 地址启用</span>
            <button
              type="button"
              class="px-2.5 py-1 rounded-full bg-white/20 font-bold flex-shrink-0"
              @click="openCustomSupabasePanel"
            >
              去填写
            </button>
          </div>
        </template>
      </div>
    </div>

    <!-- ==================== 2. 网易云扫码同步（免抓 Cookie） ==================== -->
    <div
      v-if="showCommonSections"
      class="rounded-[20px] p-4 bg-white dark:bg-[#131316] border border-slate-200/90 dark:border-white/[0.08] shadow-[0_2px_12px_rgba(15,23,42,0.05)] flex items-center justify-between gap-3 flex-wrap"
    >
      <div class="flex items-center gap-3 min-w-0 flex-1">
        <div
          class="w-10 h-10 rounded-2xl bg-rose-50 dark:bg-rose-500/15 text-rose-500 flex items-center justify-center flex-shrink-0"
        >
          <i class="ri-netease-cloud-music-fill text-xl"></i>
        </div>
        <div class="min-w-0">
          <div class="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5">
            <span>网易云扫码同步</span>
            <span
              v-if="userStore.hasNeteaseAuth"
              class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
            >
              已连接
            </span>
          </div>
          <div class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {{
              userStore.hasNeteaseAuth
                ? '已免 Cookie 同步网易云最近播放、红心歌单，听满 30 秒自动打卡回传'
                : '扫一下即可直接同步网易云播放历史与红心，不再需要手动抓 Cookie'
            }}
          </div>
        </div>
      </div>
      <s-btn
        v-if="!userStore.hasNeteaseAuth"
        variant="primary"
        @click="router.push('/login')"
      >
        去扫码登录
      </s-btn>
    </div>

    <!-- ==================== 3. 发给微信 / 本地一键备份 ==================== -->
    <div
      v-if="showAdvancedSections"
      class="rounded-[20px] p-4 bg-white dark:bg-[#131316] border border-slate-200/90 dark:border-white/[0.08] shadow-[0_2px_12px_rgba(15,23,42,0.05)] space-y-3"
    >
      <div>
        <div class="text-sm font-extrabold text-slate-900 dark:text-white">
          离线换机备份（可发给微信「文件传输助手」）
        </div>
        <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          不连任何云端也能搬家：一键复制备份发到自己微信，换新手机粘贴即可完整恢复
        </p>
      </div>

      <div class="flex items-center gap-2 flex-wrap">
        <s-btn variant="primary" @click="handleExportEncryptedJsonFile">
          <i class="ri-shield-keyhole-line mr-1"></i>一键导出加密备份（JSON）
        </s-btn>
        <s-btn @click="triggerFileImport">
          <i class="ri-upload-2-line mr-1"></i>导入备份恢复
        </s-btn>
        <s-btn @click="handleCopyBackupJson">
          <i class="ri-wechat-line mr-1"></i>复制备份发微信
        </s-btn>
        <s-btn @click="showPasteBox = !showPasteBox">
          <i class="ri-clipboard-line mr-1"></i>{{ showPasteBox ? '收起粘贴框' : '粘贴恢复' }}
        </s-btn>
        <s-btn @click="handleExportJsonFile">
          <i class="ri-download-2-line mr-1"></i>导出明文 JSON
        </s-btn>
        <input
          ref="fileInputRef"
          type="file"
          accept=".json,application/json,text/plain"
          class="hidden"
          @change="handleFileSelected"
        />
      </div>

      <!-- 加密备份口令（留空自动复用当前同步口令） -->
      <div class="flex items-center gap-2 flex-wrap">
        <n-input
          v-model:value="backupPassphrase"
          type="password"
          show-password-on="click"
          size="small"
          class="flex-1 min-w-[200px]"
          placeholder="加密备份/解密口令（留空自动使用当前同步口令，至少 10 位字母+数字）"
        />
      </div>

      <!-- 本地同步快照一键回滚（每次覆盖/合并前自动保存最近 5 份） -->
      <p v-if="cloudSyncStore.backupWriteFailed" role="status" class="mb-2 text-sm text-amber-700 dark:text-amber-300">
        本次同步前未能保存新备份，已有备份仍保留。请检查设备存储空间。
      </p>
      <div
        v-if="cloudSyncStore.localBackups.length > 0"
        class="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2"
      >
        <div class="flex items-center justify-between">
          <span class="text-xs font-extrabold text-slate-700 dark:text-slate-200">
            <i class="ri-history-line mr-1 text-amber-500"></i>
            本地安全快照（最近 {{ cloudSyncStore.localBackups.length }} 份 · 支持一键回滚）
          </span>
        </div>
        <div class="space-y-1.5">
          <div
            v-for="bak in cloudSyncStore.localBackups"
            :key="bak.id"
            class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/70 dark:border-slate-700/60"
          >
            <div class="min-w-0">
              <div class="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                {{ formatBackupReason(bak.reason) }} · v{{ bak.revision }}
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400">
                {{ formatConflictTime(bak.createdAt) }} · 喜欢 {{ bak.favoritesCount }} 首 · 历史 {{ bak.songsCount }} 首
              </div>
            </div>
            <button
              type="button"
              class="px-3 py-1 rounded-full text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 flex-shrink-0 transition-colors"
              @click="handleRollbackBackup(bak.id)"
            >
              一键回滚
            </button>
          </div>
        </div>
      </div>

      <div v-if="showPasteBox" class="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <span class="text-xs font-bold text-slate-600 dark:text-slate-300">恢复模式</span>
          <div class="inline-flex rounded-full bg-slate-100 dark:bg-slate-800 p-0.5 text-[11px]">
            <button
              type="button"
              class="px-2.5 py-1 rounded-full font-bold transition-colors"
              :class="
                importMode === 'merge'
                  ? 'bg-white dark:bg-slate-700 text-amber-600 dark:text-amber-300 shadow-sm'
                  : 'text-slate-500'
              "
              @click="importMode = 'merge'"
            >
              智能合并（不覆盖现有）
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-full font-bold transition-colors"
              :class="
                importMode === 'replace'
                  ? 'bg-white dark:bg-slate-700 text-rose-600 dark:text-rose-300 shadow-sm'
                  : 'text-slate-500'
              "
              @click="importMode = 'replace'"
            >
              覆盖恢复
            </button>
          </div>
        </div>
        <n-input
          v-model:value="pastedJson"
          type="textarea"
          :rows="4"
          placeholder="把从旧手机复制的备份内容粘贴到这里..."
        />
        <s-btn variant="primary" :disabled="!pastedJson.trim()" @click="handleImportPasted">
          确认恢复数据
        </s-btn>
      </div>
    </div>

    <!-- ==================== 4. 自动同步与同步内容开关 ==================== -->
    <setting-section v-if="showCommonSections" title="同步内容与自动策略">
      <setting-item
        inline
        title="打开 App 自动双向同步"
        description="每次启动自动同步其他设备的新记录（静默无打扰）"
      >
        <n-switch v-model:value="config.autoSyncOnLaunch" @update:value="handleConfigChange">
          <template #checked>开</template>
          <template #unchecked>关</template>
        </n-switch>
      </setting-item>

      <setting-item
        inline
        title="听歌后自动后台备份"
        description="切歌后自动增量同步最新记录（45 秒节流，省电省流量）"
      >
        <n-switch v-model:value="config.autoSyncOnPlay" @update:value="handleConfigChange">
          <template #checked>开</template>
          <template #unchecked>关</template>
        </n-switch>
      </setting-item>

      <setting-item inline title="同步播放历史" description="歌曲、歌单、专辑与播客最近播放">
        <n-switch v-model:value="config.syncHistory" @update:value="handleConfigChange">
          <template #checked>开</template>
          <template #unchecked>关</template>
        </n-switch>
      </setting-item>

      <setting-item inline title="同步「我喜欢的歌曲」" description="同步本地红心和不喜欢的歌曲">
        <n-switch v-model:value="config.syncFavorites" @update:value="handleConfigChange">
          <template #checked>开</template>
          <template #unchecked>关</template>
        </n-switch>
      </setting-item>

      <setting-item
        inline
        title="同步听歌时长统计"
        description="累计时长、每日柱状图、听歌作息与歌手排行"
      >
        <n-switch v-model:value="config.syncListeningStats" @update:value="handleConfigChange">
          <template #checked>开</template>
          <template #unchecked>关</template>
        </n-switch>
      </setting-item>
    </setting-section>

    <!-- ==================== 5. 默认折叠：极客高级同步（WebDAV / GitHub / 自定义节点） ==================== -->
    <div
      v-if="showAdvancedSections"
      class="rounded-[20px] bg-white dark:bg-[#131316] border border-slate-200/90 dark:border-white/[0.08] shadow-[0_2px_12px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      <button
        type="button"
        class="w-full px-4 py-3.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors"
        @click="showAdvanced = !showAdvanced"
      >
        <div class="flex items-center gap-2 min-w-0">
          <i class="ri-tools-line text-slate-500 dark:text-slate-400"></i>
          <div>
            <div class="text-xs font-extrabold text-slate-700 dark:text-slate-200">
              极客进阶同步（WebDAV / GitHub 私有云 / 自建节点）
            </div>
            <div class="text-[11px] text-slate-400 mt-0.5">
              普通用户无需配置这里，用顶部的「一键口令云同步」即可
            </div>
          </div>
        </div>
        <i
          class="ri-arrow-down-s-line text-lg text-slate-400 transition-transform duration-200 flex-shrink-0"
          :class="{ 'rotate-180': showAdvanced }"
        ></i>
      </button>

      <div
        v-if="showAdvanced"
        class="px-4 pb-4 pt-2 border-t border-slate-100 dark:border-slate-800 space-y-4"
      >
        <div class="grid grid-cols-3 gap-1.5 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800/90">
          <button
            v-for="tab in advancedTabs"
            :key="tab.id"
            type="button"
            class="py-1.5 px-2 rounded-xl text-xs font-bold transition-all"
            :class="
              activeAdvancedTab === tab.id
                ? 'bg-white dark:bg-slate-700 text-amber-600 dark:text-amber-300 shadow-sm'
                : 'text-slate-600 dark:text-slate-300'
            "
            @click="activeAdvancedTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <!-- 进阶子面板 A：自定义 Supabase 免费节点 -->
        <div v-if="activeAdvancedTab === 'supabase'" class="space-y-3">
          <p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            可填写你自己部署的 Supabase 免费云节点（留空则使用内置默认节点）。建表脚本见开源仓库
            <code class="font-mono">sync-server/supabase/schema.sql</code>。
          </p>
          <div>
            <label class="block text-xs font-bold text-slate-700 dark:text-slate-200 mb-1">
              Supabase Project URL
            </label>
            <n-input
              v-model:value="config.quick.customSupabaseUrl"
              placeholder="例如 https://xxxxxxxx.supabase.co"
              clearable
            />
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-700 dark:text-slate-200 mb-1">
              Supabase 公开 anon / publishable key
            </label>
            <n-input
              v-model:value="config.quick.customSupabaseAnonKey"
              type="password"
              show-password-on="click"
              placeholder="填入公开 anon key（切勿填 service_role）"
            />
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <s-btn :disabled="cloudSyncStore.testing" @click="handleSaveAndTest('quick')">
              {{ cloudSyncStore.testing ? '测试中...' : '保存并测试连接' }}
            </s-btn>
          </div>
        </div>

        <!-- 进阶子面板 B：WebDAV -->
        <div v-else-if="activeAdvancedTab === 'webdav'" class="space-y-3">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-xs text-slate-500">快捷预设：</span>
            <button
              v-for="preset in webdavPresets"
              :key="preset.name"
              type="button"
              class="px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors"
              :class="
                config.webdav.serverUrl.startsWith(preset.url)
                  ? 'bg-amber-50 border-amber-300 text-amber-700 dark:bg-amber-500/20 dark:border-amber-400/40 dark:text-amber-300'
                  : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-300'
              "
              @click="applyWebdavPreset(preset.url)"
            >
              {{ preset.name }}
            </button>
          </div>
          <n-input
            v-model:value="config.webdav.serverUrl"
            placeholder="WebDAV 地址（如 https://dav.jianguoyun.com/dav/）"
            clearable
          />
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <n-input v-model:value="config.webdav.username" placeholder="账号 / 邮箱" clearable />
            <n-input
              v-model:value="config.webdav.password"
              type="password"
              show-password-on="click"
              placeholder="第三方应用密码"
            />
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <n-input v-model:value="config.webdav.folderPath" placeholder="/XiaoPangNaiwaMusic" />
            <n-input v-model:value="config.webdav.fileName" placeholder="sync-data-v1.json" />
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <s-btn :disabled="cloudSyncStore.testing" @click="handleSaveAndTest('webdav')">
              测试连接
            </s-btn>
            <s-btn
              variant="primary"
              :disabled="cloudSyncStore.syncing"
              @click="handleSaveAndSync('webdav')"
            >
              切换为 WebDAV 并同步
            </s-btn>
          </div>
        </div>

        <!-- 进阶子面板 C：GitHub Gist -->
        <div v-else class="space-y-3">
          <n-input
            v-model:value="config.github.token"
            type="password"
            show-password-on="click"
            placeholder="GitHub PAT（仅勾选 gist 权限）"
          />
          <p class="text-[11px] leading-relaxed text-amber-700/90 dark:text-amber-300/85 bg-amber-50/70 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-400/20 rounded-xl px-3 py-2">
            <i class="ri-shield-keyhole-line mr-1"></i>
            {{
              hasSecureSecretPersistence
                ? isDesktopSecureShell
                  ? '已启用系统加密存储：同步口令、WebDAV 密码与 GitHub PAT 仅通过系统 safeStorage 加密保存，绝不写入明文 localStorage。'
                  : '已启用系统硬件加密存储：同步口令、WebDAV 密码与 GitHub PAT 仅加密保存在 Android Keystore / iOS Keychain，绝不写入明文 localStorage。'
                : '安全提示：Web/PWA 端 GitHub PAT、WebDAV 密码与同步口令默认仅存当次页面内存（刷新后需重新输入，不落 localStorage）；建议使用 Fine-grained 且仅勾选 Gists 权限的短期 Token。'
            }}
          </p>
          <n-input
            v-model:value="config.github.gistId"
            placeholder="私有 Gist ID（留空首次自动创建，换机自动发现）"
            clearable
          />
          <div class="flex items-center gap-2 flex-wrap">
            <s-btn :disabled="cloudSyncStore.testing" @click="handleSaveAndTest('github')">
              测试连接
            </s-btn>
            <s-btn
              variant="primary"
              :disabled="cloudSyncStore.syncing"
              @click="handleSaveAndSync('github')"
            >
              切换为 GitHub 云并同步
            </s-btn>
          </div>
        </div>
      </div>
    </div>

    <!-- ==================== 5.5 同步前变更预览与确认弹窗 ==================== -->
    <n-modal
      :show="Boolean(cloudSyncStore.pendingSyncPreview)"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="true"
      class="max-w-[480px] w-[92vw] rounded-3xl"
      title="同步前变更预览"
      @close="cloudSyncStore.dismissPendingSyncPreview"
      @update:show="(val: boolean) => { if (!val) cloudSyncStore.dismissPendingSyncPreview(); }"
    >
      <div v-if="cloudSyncStore.pendingSyncPreview" class="space-y-3.5">
        <div
          class="rounded-2xl p-3.5 bg-sky-50/90 dark:bg-sky-500/10 border border-sky-200/80 dark:border-sky-400/25 space-y-1.5"
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <span class="text-sm font-extrabold text-sky-900 dark:text-sky-200">
              {{ cloudSyncStore.pendingSyncPreview.preview.summaryText }}
            </span>
            <span
              v-if="cloudSyncStore.pendingSyncPreview.hasConflict"
              class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300"
            >
              检测到双端修改
            </span>
          </div>
          <div class="text-[11px] text-slate-600 dark:text-zinc-400 flex items-center gap-3 flex-wrap">
            <span>
              本机：喜欢 {{ cloudSyncStore.pendingSyncPreview.localSummary.favoritesCount }} · 历史
              {{ cloudSyncStore.pendingSyncPreview.localSummary.songsCount }} · 歌单
              {{ cloudSyncStore.pendingSyncPreview.localSummary.playlistsCount }}
            </span>
            <span v-if="cloudSyncStore.pendingSyncPreview.preview.hasRemote">
              云端：喜欢 {{ cloudSyncStore.pendingSyncPreview.remoteSummary.favoritesCount }} · 历史
              {{ cloudSyncStore.pendingSyncPreview.remoteSummary.songsCount }} · 歌单
              {{ cloudSyncStore.pendingSyncPreview.remoteSummary.playlistsCount }}
            </span>
          </div>
        </div>

        <!-- 可展开差异列表 -->
        <div
          class="rounded-2xl border border-slate-200/80 dark:border-white/[0.08] bg-slate-50/70 dark:bg-[#1C1C22]/70 overflow-hidden"
        >
          <button
            type="button"
            class="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-bold text-slate-700 dark:text-zinc-200"
            @click="showPreviewDiff = !showPreviewDiff"
          >
            <span class="flex items-center gap-1.5">
              <i class="ri-git-commit-line text-amber-500"></i>
              <span>查看差异明细</span>
              <span class="text-[11px] font-normal text-slate-500 dark:text-zinc-400">
                （{{ totalPreviewDiffCount }} 项可见变化）
              </span>
            </span>
            <i
              class="ri-arrow-down-s-line text-base text-slate-400 transition-transform duration-200"
              :class="{ 'rotate-180': showPreviewDiff }"
            ></i>
          </button>

          <div
            v-if="showPreviewDiff"
            class="px-3.5 pb-3 pt-2 border-t border-slate-200/70 dark:border-white/[0.06] max-h-56 overflow-y-auto space-y-2.5 text-xs"
          >
            <div v-if="cloudSyncStore.pendingSyncPreview.preview.diffItems.favorites.length > 0" class="space-y-1">
              <div class="text-[11px] font-bold text-rose-600 dark:text-rose-400">
                我喜欢的歌曲（+{{ cloudSyncStore.pendingSyncPreview.preview.addedFavorites }}）
              </div>
              <div
                v-for="item in cloudSyncStore.pendingSyncPreview.preview.diffItems.favorites"
                :key="`fav_${item.source}_${item.id}`"
                class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#131316]"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 dark:text-zinc-100 truncate">{{ item.title }}</div>
                  <div class="text-[10px] text-slate-500 dark:text-zinc-400 truncate">{{ item.subtitle }}</div>
                </div>
                <span
                  class="px-2 py-0.5 rounded-full text-[10px] font-bold flex-shrink-0"
                  :class="
                    item.source === 'remote'
                      ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                  "
                >
                  {{ item.source === 'remote' ? '云端' : '本机' }}
                </span>
              </div>
            </div>

            <div v-if="cloudSyncStore.pendingSyncPreview.preview.diffItems.history.length > 0" class="space-y-1">
              <div class="text-[11px] font-bold text-amber-600 dark:text-amber-400">
                播放历史（+{{ cloudSyncStore.pendingSyncPreview.preview.addedHistory }}）
              </div>
              <div
                v-for="item in cloudSyncStore.pendingSyncPreview.preview.diffItems.history"
                :key="`hist_${item.source}_${item.id}`"
                class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#131316]"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 dark:text-zinc-100 truncate">{{ item.title }}</div>
                  <div class="text-[10px] text-slate-500 dark:text-zinc-400 truncate">{{ item.subtitle }}</div>
                </div>
                <span
                  class="px-2 py-0.5 rounded-full text-[10px] font-bold flex-shrink-0"
                  :class="
                    item.source === 'remote'
                      ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                  "
                >
                  {{ item.source === 'remote' ? '云端' : '本机' }}
                </span>
              </div>
            </div>

            <div v-if="cloudSyncStore.pendingSyncPreview.preview.diffItems.playlists.length > 0" class="space-y-1">
              <div class="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                自建歌单（+{{ cloudSyncStore.pendingSyncPreview.preview.addedPlaylists }}）
              </div>
              <div
                v-for="item in cloudSyncStore.pendingSyncPreview.preview.diffItems.playlists"
                :key="`pl_${item.source}_${item.id}`"
                class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#131316]"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 dark:text-zinc-100 truncate">{{ item.title }}</div>
                  <div class="text-[10px] text-slate-500 dark:text-zinc-400 truncate">{{ item.subtitle }}</div>
                </div>
                <span
                  class="px-2 py-0.5 rounded-full text-[10px] font-bold flex-shrink-0"
                  :class="
                    item.source === 'remote'
                      ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300'
                      : item.source === 'both'
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                        : 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                  "
                >
                  {{ item.source === 'remote' ? '云端' : item.source === 'both' ? '合并' : '本机' }}
                </span>
              </div>
            </div>

            <div
              v-if="totalPreviewDiffCount === 0"
              class="text-center py-2 text-[11px] text-slate-500 dark:text-zinc-400"
            >
              仅听歌统计或偏好配置有增量更新，同步后将自动保留较新版本
            </div>
          </div>
        </div>

        <!-- 合并策略选择（默认选中推荐智能合并） -->
        <div class="space-y-1.5">
          <button
            type="button"
            class="w-full px-3.5 py-2.5 rounded-2xl border text-left transition-all flex items-center gap-2.5"
            :class="
              selectedPreviewStrategy === 'smart-merge'
                ? 'border-amber-500 bg-amber-50/90 dark:bg-amber-500/15'
                : 'border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#1C1C22]'
            "
            @click="selectedPreviewStrategy = 'smart-merge'"
          >
            <i
              class="text-base"
              :class="
                selectedPreviewStrategy === 'smart-merge'
                  ? 'ri-checkbox-circle-fill text-amber-500'
                  : 'ri-checkbox-blank-circle-line text-slate-400'
              "
            ></i>
            <div class="min-w-0 flex-1">
              <div class="text-xs font-extrabold text-slate-900 dark:text-white">
                智能合并（推荐）
              </div>
              <div class="text-[11px] text-slate-500 dark:text-zinc-400">
                保留双方全部喜欢、历史与歌单并去重，同时自动留存本机回滚快照
              </div>
            </div>
          </button>

          <div
            v-if="cloudSyncStore.pendingSyncPreview.preview.hasRemote"
            class="grid grid-cols-2 gap-2"
          >
            <button
              type="button"
              class="px-3 py-2 rounded-2xl border text-left transition-all flex items-center gap-2"
              :class="
                selectedPreviewStrategy === 'use-remote'
                  ? 'border-sky-500 bg-sky-50/90 dark:bg-sky-500/15'
                  : 'border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#1C1C22]'
              "
              @click="selectedPreviewStrategy = 'use-remote'"
            >
              <i
                class="text-sm"
                :class="
                  selectedPreviewStrategy === 'use-remote'
                    ? 'ri-checkbox-circle-fill text-sky-500'
                    : 'ri-checkbox-blank-circle-line text-slate-400'
                "
              ></i>
              <span class="text-xs font-bold text-slate-800 dark:text-zinc-100">以云端为准</span>
            </button>
            <button
              type="button"
              class="px-3 py-2 rounded-2xl border text-left transition-all flex items-center gap-2"
              :class="
                selectedPreviewStrategy === 'overwrite-remote'
                  ? 'border-rose-500 bg-rose-50/90 dark:bg-rose-500/15'
                  : 'border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#1C1C22]'
              "
              @click="selectedPreviewStrategy = 'overwrite-remote'"
            >
              <i
                class="text-sm"
                :class="
                  selectedPreviewStrategy === 'overwrite-remote'
                    ? 'ri-checkbox-circle-fill text-rose-500'
                    : 'ri-checkbox-blank-circle-line text-slate-400'
                "
              ></i>
              <span class="text-xs font-bold text-slate-800 dark:text-zinc-100">以本机覆盖云端</span>
            </button>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 pt-1">
          <s-btn @click="cloudSyncStore.dismissPendingSyncPreview">取消</s-btn>
          <s-btn
            variant="primary"
            :loading="cloudSyncStore.syncing"
            @click="handleConfirmPreviewSync"
          >
            确认同步
          </s-btn>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 6. 多端并发更新冲突三选一弹窗 ==================== -->
    <n-modal
      :show="Boolean(cloudSyncStore.pendingConflict)"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="false"
      class="max-w-[460px] w-[92vw] rounded-3xl"
      title="检测到云端版本冲突"
      @close="cloudSyncStore.dismissPendingConflict"
    >
      <div v-if="cloudSyncStore.pendingConflict" class="space-y-4">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          云端数据已被其他设备更新，同时本机也存在尚未上传的修改。为避免误覆盖丢失歌曲，请选择处理方式（执行前会自动留存本机快照支持回滚）：
        </p>

        <!-- 差异预览条：本机新增 X 首 / 云端新增 Y 首 -->
        <div
          class="rounded-2xl px-3.5 py-2.5 bg-amber-50/90 dark:bg-amber-500/15 border border-amber-200/80 dark:border-amber-400/30 flex items-center justify-between gap-2 flex-wrap text-xs"
        >
          <span class="font-extrabold text-amber-800 dark:text-amber-200">
            本机新增 {{ cloudSyncStore.pendingConflict.diffPreview.localAddedTotal }} 首 / 云端新增
            {{ cloudSyncStore.pendingConflict.diffPreview.remoteAddedTotal }} 首
          </span>
          <span class="text-[11px] text-amber-700/80 dark:text-amber-300/80">
            （喜欢：本机 +{{ cloudSyncStore.pendingConflict.diffPreview.localOnlyFavorites }} · 云端 +{{ cloudSyncStore.pendingConflict.diffPreview.remoteOnlyFavorites }}）
          </span>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <div
            class="rounded-2xl p-3 bg-slate-50 dark:bg-slate-800/80 border border-slate-200/80 dark:border-slate-700/80 space-y-1.5"
          >
            <div class="flex items-center justify-between gap-1">
              <span class="text-xs font-extrabold text-slate-800 dark:text-slate-100">本机数据</span>
              <span
                class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-mono text-[10px] font-bold"
              >
                v{{ cloudSyncStore.pendingConflict.localSummary.revision }}
              </span>
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">
              设备：{{ cloudSyncStore.pendingConflict.localSummary.deviceName }}
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">
              喜欢 {{ cloudSyncStore.pendingConflict.localSummary.favoritesCount }} 首 · 历史
              {{ cloudSyncStore.pendingConflict.localSummary.songsCount }} 首
            </div>
            <div class="text-[11px] text-slate-400">
              {{ formatConflictTime(cloudSyncStore.pendingConflict.localSummary.updatedAt) }}
            </div>
          </div>

          <div
            class="rounded-2xl p-3 bg-sky-50/70 dark:bg-sky-900/20 border border-sky-200/80 dark:border-sky-500/30 space-y-1.5"
          >
            <div class="flex items-center justify-between gap-1">
              <span class="text-xs font-extrabold text-sky-900 dark:text-sky-100">云端数据</span>
              <span
                class="px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-500/25 text-sky-700 dark:text-sky-300 font-mono text-[10px] font-bold"
              >
                v{{ cloudSyncStore.pendingConflict.remoteSummary.revision }}
              </span>
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">
              设备：{{ cloudSyncStore.pendingConflict.remoteSummary.deviceName }}
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">
              喜欢 {{ cloudSyncStore.pendingConflict.remoteSummary.favoritesCount }} 首 · 历史
              {{ cloudSyncStore.pendingConflict.remoteSummary.songsCount }} 首
            </div>
            <div class="text-[11px] text-slate-400">
              {{ formatConflictTime(cloudSyncStore.pendingConflict.remoteSummary.updatedAt) }}
            </div>
          </div>
        </div>

        <div class="space-y-2 pt-1">
          <button
            type="button"
            :disabled="cloudSyncStore.syncing"
            class="w-full py-2.5 px-4 rounded-2xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-white font-extrabold text-xs shadow-md transition-all active:scale-[0.98] disabled:opacity-50"
            @click="handleResolveConflict('smart-merge')"
          >
            智能合并（推荐）· 保留双方全部喜欢与历史，配置取较新版本
          </button>
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              :disabled="cloudSyncStore.syncing"
              class="py-2.5 px-3 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs transition-colors disabled:opacity-50"
              @click="handleResolveConflict('use-remote')"
            >
              以云端为准
            </button>
            <button
              type="button"
              :disabled="cloudSyncStore.syncing"
              class="py-2.5 px-3 rounded-2xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-500/15 dark:hover:bg-rose-500/25 text-rose-600 dark:text-rose-300 font-bold text-xs transition-colors disabled:opacity-50"
              @click="handleResolveConflict('overwrite-remote')"
            >
              覆盖云端
            </button>
          </div>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 6.5 云端批量删除二次确认弹窗 ==================== -->
    <n-modal
      v-if="cloudSyncStore.pendingRemoteDeletion"
      :show="Boolean(cloudSyncStore.pendingRemoteDeletion.modalOpen)"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="true"
      class="max-w-[460px] w-[92vw] rounded-3xl"
      :title="primaryDeletionModalTitle"
      @close="cloudSyncStore.closePendingRemoteDeletionModal"
      @update:show="(val: boolean) => { if (!val) cloudSyncStore.closePendingRemoteDeletionModal(); }"
    >
      <div class="space-y-3.5">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          以下删除来自其他设备（<span class="font-bold text-slate-800 dark:text-zinc-100">{{
            cloudSyncStore.pendingRemoteDeletion.remoteDeviceName
          }}</span>），继续同步将从本机移除
          <span class="font-extrabold text-rose-600 dark:text-rose-400">
            {{ cloudSyncStore.pendingRemoteDeletion.diff.totalDeleted }}
          </span>
          项现有数据：
        </p>

        <div class="space-y-2.5 max-h-60 overflow-y-auto pr-0.5">
          <div
            v-for="cat in pendingDeletionVisibleCategories"
            :key="cat.key"
            class="rounded-2xl p-3 bg-slate-50 dark:bg-[#1C1C22] border border-slate-200/80 dark:border-white/[0.08] space-y-1.5"
          >
            <div class="flex items-center justify-between gap-2 text-xs font-extrabold text-slate-800 dark:text-zinc-100">
              <span>{{ cat.label }}（将删除 {{ cat.deletedCount }} 项）</span>
              <span
                v-if="cat.exceedsThreshold"
                class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300"
              >
                需确认
              </span>
            </div>
            <div class="space-y-1">
              <div
                v-for="(item, idx) in expandedDeletionCategories[cat.key]
                  ? cat.deletedItems
                  : cat.deletedItems.slice(0, 3)"
                :key="`${cat.key}_${item.id}_${idx}`"
                class="text-xs text-slate-700 dark:text-zinc-200 truncate px-2 py-1 rounded-lg bg-white dark:bg-[#131316]"
              >
                <span>{{ item.label }}</span>
                <span v-if="item.sublabel" class="text-[10px] text-slate-400 ml-1.5">
                  {{ item.sublabel }}
                </span>
              </div>
            </div>
            <button
              v-if="cat.deletedItems.length > 3"
              type="button"
              class="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:opacity-80"
              @click="expandedDeletionCategories[cat.key] = !expandedDeletionCategories[cat.key]"
            >
              {{
                expandedDeletionCategories[cat.key]
                  ? '收起部分'
                  : `展开全部（共 ${cat.deletedItems.length} 项）`
              }}
            </button>
          </div>
        </div>

        <p class="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed bg-sky-50/70 dark:bg-sky-500/10 border border-sky-200/70 dark:border-sky-400/20 rounded-xl px-3 py-2">
          选择「{{ primaryKeepButtonLabel }}」后，这些条目会保留并在同步时写回云端，同步回其他设备，不会在之后再次询问或被旧删除记录清掉；关闭弹窗则保持「待确认」。
        </p>

        <div class="flex items-center justify-end gap-2 pt-1 flex-wrap">
          <button
            type="button"
            :disabled="cloudSyncStore.syncing"
            class="px-3.5 py-2 rounded-full text-xs font-bold border border-rose-300 dark:border-rose-500/40 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/15 disabled:opacity-50"
            @click="handleResolveDeletion('approve')"
          >
            同意删除
          </button>
          <button
            ref="keepDeletionBtnRef"
            type="button"
            :disabled="cloudSyncStore.syncing"
            class="px-4 py-2 rounded-full text-xs font-extrabold bg-blue-600 hover:bg-blue-500 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:ring-offset-1 text-white shadow-sm disabled:opacity-50"
            @click="handleResolveDeletion('keep')"
          >
            {{ primaryKeepButtonLabel }}
          </button>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 7. 本地扫码导入同步口令弹窗（Web / Android） ==================== -->
    <n-modal
      v-model:show="showQrScannerModal"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="true"
      class="max-w-[440px] w-[92vw] rounded-3xl"
      title="扫码导入同步口令"
      @close="closeQrScannerModal"
    >
      <div class="space-y-3">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          请将摄像头对准另一台设备显示的同步口令二维码（仅支持本应用 <span class="font-mono font-bold">XPNW-SYNC:v1:</span> 格式，画面仅在本地识别，绝不上传网络）。
        </p>

        <div class="relative w-full aspect-square max-h-[300px] mx-auto rounded-2xl overflow-hidden bg-slate-950 flex items-center justify-center">
          <video
            ref="qrVideoRef"
            autoplay
            muted
            playsinline
            class="w-full h-full object-cover"
          ></video>
          <div class="pointer-events-none absolute inset-8 rounded-2xl border-2 border-sky-400/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]"></div>
          <div
            v-if="qrScannerStatusText"
            class="absolute inset-x-3 bottom-3 px-3 py-2 rounded-xl bg-black/75 text-white text-[11px] text-center leading-relaxed"
          >
            {{ qrScannerStatusText }}
          </div>
        </div>

        <input
          ref="qrImageInputRef"
          type="file"
          accept="image/*"
          class="hidden"
          @change="handleQrImageFileSelected"
        />

        <div class="flex items-center justify-between gap-2 pt-1 flex-wrap">
          <s-btn @click="triggerQrImagePick">
            <i class="ri-image-line mr-1"></i>从相册/图片识别
          </s-btn>
          <s-btn @click="closeQrScannerModal">取消</s-btn>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 8. 退出并清除待迁移新口令二次确认弹窗 ==================== -->
    <n-modal
      v-model:show="showDisconnectClearPendingModal"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="true"
      class="max-w-[460px] w-[92vw] rounded-3xl"
      title="二次确认 · 退出并清除待迁移口令"
    >
      <div class="space-y-3">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          本设备当前还保留着待升级的 80 位新口令。如果云端已写入该新口令的数据，清除后将无法再从本设备恢复此口令。确认仍要清除并退出吗？
        </p>

        <div class="rounded-2xl p-3 bg-sky-50/90 dark:bg-sky-500/10 border border-sky-200/80 dark:border-sky-400/30 space-y-1.5">
          <div class="text-[11px] font-bold text-sky-900 dark:text-sky-200">当前待迁移的 80 位新口令：</div>
          <div class="font-mono text-xs font-extrabold text-sky-950 dark:text-sky-100 break-all select-all">
            {{ cloudSyncStore.pendingMigrationCode }}
          </div>
          <div class="pt-1">
            <s-btn @click="handleCopySpecificSyncCode(cloudSyncStore.pendingMigrationCode)">
              <i class="ri-file-copy-line mr-1"></i>先复制保存新口令
            </s-btn>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 pt-1 flex-wrap">
          <s-btn
            variant="primary"
            @click="confirmResumeFromClearModal"
          >
            {{
              clearModalDisconnectAfter && cloudSyncStore.isQuickSyncConfigured && cloudSyncStore.pendingMigrationMatchesCurrentCode
                ? '返回并继续升级'
                : '暂不清除，返回保留'
            }}
          </s-btn>
          <button
            type="button"
            class="px-4 py-2 rounded-full text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-sm"
            @click="confirmDisconnectAndClearPending"
          >
            {{ clearModalDisconnectAfter ? '确认退出并清除待迁移口令' : '确认清除待迁移口令' }}
          </button>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 10. 检测到不匹配的待迁移新口令：展示并二次确认放弃 ==================== -->
    <n-modal
      v-model:show="showAbandonPendingForUpgradeModal"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="true"
      class="max-w-[460px] w-[92vw] rounded-3xl"
      title="检测到其他口令的待迁移新口令"
    >
      <div class="space-y-3">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          本设备当前还保存着另一个旧口令尚未完成升级的 80 位新口令（或缺少原口令绑定信息）。为防止新旧口令串号导致覆盖，系统不会把该新口令复用给当前口令。建议先切回原旧口令完成升级；若确需放弃该待迁移口令并为当前口令生成全新口令，请先复制保存下方口令并确认。
        </p>

        <div class="rounded-2xl p-3 bg-sky-50/90 dark:bg-sky-500/10 border border-sky-200/80 dark:border-sky-400/30 space-y-2">
          <div class="text-[11px] font-bold text-sky-900 dark:text-sky-200">当前保存的待迁移 80 位新口令：</div>
          <div class="font-mono text-xs font-extrabold text-sky-950 dark:text-sky-100 break-all select-all">
            {{ cloudSyncStore.pendingMigrationCode }}
          </div>
          <div class="flex items-center gap-2 pt-0.5">
            <s-btn @click="handleCopySpecificSyncCode(cloudSyncStore.pendingMigrationCode)">
              <i class="ri-file-copy-line mr-1"></i>复制该待迁移口令
            </s-btn>
          </div>
        </div>

        <label class="flex items-start gap-2 rounded-2xl p-2.5 bg-rose-50/85 dark:bg-rose-500/10 border border-rose-200/75 dark:border-rose-400/25 cursor-pointer select-none">
          <input
            v-model="abandonPendingConfirmedChecked"
            type="checkbox"
            class="mt-0.5 accent-rose-600 rounded cursor-pointer"
          />
          <span class="text-xs text-rose-900 dark:text-rose-200 leading-relaxed">
            我已复制保存上述待迁移口令，确认放弃它并改为升级当前同步口令。
          </span>
        </label>

        <div class="flex items-center justify-end gap-2 pt-1 flex-wrap">
          <s-btn variant="primary" @click="showAbandonPendingForUpgradeModal = false">
            暂不放弃，返回先处理原口令
          </s-btn>
          <button
            type="button"
            :disabled="!abandonPendingConfirmedChecked || cloudSyncStore.syncing"
            class="px-4 py-2 rounded-full text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-sm disabled:opacity-45 disabled:cursor-not-allowed"
            @click="confirmAbandonPendingAndUpgrade"
          >
            确认放弃原待迁移口令并继续升级
          </button>
        </div>
      </div>
    </n-modal>

    <!-- ==================== 9. 网页版升级迁移前新口令保存确认弹窗 ==================== -->
    <n-modal
      v-model:show="showWebMigrationConfirmModal"
      preset="card"
      :z-index="12000"
      :bordered="false"
      :mask-closable="false"
      class="max-w-[460px] w-[92vw] rounded-3xl"
      title="写云端前请先保存 80 位新同步口令"
    >
      <div class="space-y-3">
        <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          网页版浏览器缓存可能被清理，且一旦迁移完成，旧口令记录将被覆盖为空标记。为防止丢失数据，请在写入云端前先复制或抄写保存本次新口令（PBKDF2 60 万轮 + HKDF），并在其他设备改用新口令同步。
        </p>

        <div class="rounded-2xl p-3 bg-sky-50/90 dark:bg-sky-500/10 border border-sky-200/80 dark:border-sky-400/30 space-y-2">
          <div class="text-[11px] font-bold text-sky-900 dark:text-sky-200">本次迁移将使用的 80 位 v3 新口令：</div>
          <div class="font-mono text-xs font-extrabold text-sky-950 dark:text-sky-100 break-all select-all">
            {{ webMigrationDraftCode }}
          </div>
          <div class="flex items-center gap-2 pt-0.5">
            <s-btn @click="handleCopySpecificSyncCode(webMigrationDraftCode)">
              <i class="ri-file-copy-line mr-1"></i>复制新口令
            </s-btn>
          </div>
        </div>

        <label class="flex items-start gap-2 rounded-2xl p-2.5 bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-400/25 cursor-pointer select-none">
          <input
            v-model="webMigrationSavedChecked"
            type="checkbox"
            class="mt-0.5 accent-amber-500 rounded cursor-pointer"
          />
          <span class="text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
            我确认已复制或抄写保存上方 80 位新口令，知晓遗失后无法通过旧口令找回。
          </span>
        </label>

        <div class="flex items-center justify-end gap-2 pt-1 flex-wrap">
          <s-btn @click="closeWebMigrationConfirmModal">暂不迁移</s-btn>
          <button
            type="button"
            :disabled="!webMigrationSavedChecked || webMigrationSubmitting"
            class="px-4 py-2 rounded-full text-xs font-bold bg-amber-500 hover:bg-amber-400 text-white shadow-sm disabled:opacity-45 disabled:cursor-not-allowed"
            @click="confirmWebMigrationAndStart"
          >
            {{ webMigrationSubmitting ? '正在迁移...' : '确认已保存，开始迁移' }}
          </button>
        </div>
      </div>
    </n-modal>
  </div>
</template>

<script setup lang="ts">
import jsQR from 'jsqr';
import { useDialog, useMessage } from 'naive-ui';
import QRCode from 'qrcode';
import { computed, nextTick, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import {
  type ClassifiedSyncError,
  type CloudSyncResult,
  type ConflictResolutionStrategy,
  type SyncProvider,
  useCloudSyncStore
} from '@/store/modules/cloudSync';
import { useFavoriteStore } from '@/store/modules/favorite';
import {
  formatDurationCompact,
  useListeningStatsStore
} from '@/store/modules/listeningStats';
import { usePlayHistoryStore } from '@/store/modules/playHistory';
import { useUserStore } from '@/store/modules/user';
import {
  getNativeCapabilities,
  hasNativeSecretStore,
  invokeAndroidAsync,
  isAndroid,
  isDesktopSecureSecretAvailable
} from '@/utils/androidBridge';
import { formatRelativeSyncTime, getCategoriesWithDeletions } from '@/utils/cloudSyncMerge';
import { encodeSyncCodeQrPayload, parseSyncCodeQrPayload } from '@/utils/syncCodeQr';
import { validateSyncCode } from '@/utils/syncCrypto';

import SBtn from '../SBtn.vue';
import SettingItem from '../SettingItem.vue';
import SettingSection from '../SettingSection.vue';

const props = withDefaults(
  defineProps<{
    mode?: 'common' | 'advanced' | 'all';
  }>(),
  { mode: 'all' }
);

const showCommonSections = computed(() => props.mode !== 'advanced');
const showAdvancedSections = computed(() => props.mode !== 'common');

const dialog = useDialog();
const message = useMessage();
const router = useRouter();
const cloudSyncStore = useCloudSyncStore();
const playHistoryStore = usePlayHistoryStore();
const favoriteStore = useFavoriteStore();
const listeningStatsStore = useListeningStatsStore();
const userStore = useUserStore();
const isNativeShell = isAndroid();
const isDesktopSecureShell = isDesktopSecureSecretAvailable();
const hasSecureSecretPersistence = hasNativeSecretStore();

const config = cloudSyncStore.config;
const inputSyncCode = ref('');
const showSyncCode = ref(true);
const showSyncQr = ref(false);
const syncQrDataUrl = ref('');
const showQrScannerModal = ref(false);
const showDisconnectClearPendingModal = ref(false);
const clearModalDisconnectAfter = ref(true);
const showAbandonPendingForUpgradeModal = ref(false);
const abandonPendingConfirmedChecked = ref(false);
const showWebMigrationConfirmModal = ref(false);
const webMigrationDraftCode = ref('');
const webMigrationSavedChecked = ref(false);
const webMigrationSubmitting = ref(false);
const qrScannerStatusText = ref('');
const qrVideoRef = ref<HTMLVideoElement | null>(null);
const qrImageInputRef = ref<HTMLInputElement | null>(null);
const editingDeviceName = ref(false);
const deviceNameDraft = ref('');
const backupPassphrase = ref('');
const showAdvanced = ref(props.mode === 'advanced');
const activeAdvancedTab = ref<'supabase' | 'webdav' | 'github'>('supabase');
const importMode = ref<'merge' | 'replace'>('merge');
const showPasteBox = ref(false);
const pastedJson = ref('');
const fileInputRef = ref<HTMLInputElement | null>(null);
const selectedPreviewStrategy = ref<ConflictResolutionStrategy>('smart-merge');
const showPreviewDiff = ref(false);
const showFailureRawDetail = ref(false);
const showActionRawDetail = ref(false);
const latestActionError = ref<ClassifiedSyncError | null>(null);
const keepDeletionBtnRef = ref<HTMLButtonElement | null>(null);
const expandedDeletionCategories = ref<Record<string, boolean>>({});
const nowTick = ref(Date.now());

const pendingDeletionVisibleCategories = computed(() => {
  const diff = cloudSyncStore.pendingRemoteDeletion?.diff;
  return getCategoriesWithDeletions(diff);
});

const primaryDeletionModalTitle = computed(() => {
  const visible = pendingDeletionVisibleCategories.value;
  if (visible.length === 1) return visible[0].modalTitle;
  return '要删除这些同步项目吗？';
});

const primaryKeepButtonLabel = computed(() => {
  const visible = pendingDeletionVisibleCategories.value;
  if (visible.length === 1) return visible[0].keepButtonLabel;
  if (visible.length > 1) return '保留这些内容';
  return '保留这些歌';
});

watch(
  () => cloudSyncStore.pendingRemoteDeletion?.modalOpen,
  (open) => {
    if (open) {
      expandedDeletionCategories.value = {};
      void nextTick(() => {
        keepDeletionBtnRef.value?.focus();
      });
    }
  }
);
let tickTimer: number | null = null;

const relativeLastSyncLabel = computed(() => {
  if (!cloudSyncStore.lastSyncAt) return '上次成功时间：尚未同步';
  return `上次成功时间：${formatRelativeSyncTime(cloudSyncStore.lastSyncAt, nowTick.value)}`;
});

const formattedLastSuccessTime = computed(() => {
  if (!cloudSyncStore.lastSyncAt) return '尚未成功同步';
  return `${formatConflictTime(cloudSyncStore.lastSyncAt)}（${formatRelativeSyncTime(cloudSyncStore.lastSyncAt, nowTick.value)}）`;
});

const quickSyncStatusPillClass = computed(() => {
  if (cloudSyncStore.isWaitingForNetwork) {
    return 'bg-amber-400/30 text-amber-50 border border-amber-200/50';
  }
  if (!cloudSyncStore.syncing && cloudSyncStore.lastFailureAt > 0) {
    return 'bg-rose-400/30 text-rose-50 border border-rose-200/50';
  }
  if (cloudSyncStore.isQuickSyncConfigured) {
    return 'bg-emerald-400/25 text-emerald-50 border border-emerald-200/40';
  }
  return 'bg-white/15 text-white/90 border border-white/25';
});

const quickSyncStatusPillText = computed(() => {
  if (cloudSyncStore.syncing) return '正在同步中...';
  if (cloudSyncStore.hasPendingRemoteDeletion || cloudSyncStore.hasPendingSyncHostConfirm) return '待确认';
  if (cloudSyncStore.isWaitingForNetwork) return '等待联网';
  if (cloudSyncStore.lastFailureAt > 0) return '同步失败';
  return cloudSyncStore.isQuickSyncConfigured ? '同步已开启' : '未开启';
});

const totalPreviewDiffCount = computed(() => {
  const d = cloudSyncStore.pendingSyncPreview?.preview?.diffItems;
  if (!d) return 0;
  return (d.favorites?.length || 0) + (d.history?.length || 0) + (d.playlists?.length || 0);
});

const startEditDeviceName = () => {
  deviceNameDraft.value = cloudSyncStore.effectiveDeviceName;
  editingDeviceName.value = true;
};

const saveDeviceNameEdit = () => {
  cloudSyncStore.setDeviceName(deviceNameDraft.value);
  editingDeviceName.value = false;
  message.success(`设备名称已更新为：${cloudSyncStore.effectiveDeviceName}`);
};

const formatBackupReason = (reason: string): string => {
  if (reason === 'before-merge') return '智能合并前快照';
  if (reason === 'before-use-remote') return '云端覆盖前快照';
  if (reason === 'before-overwrite') return '覆盖云端前快照';
  if (reason === 'before-prefs-overwrite') return '覆盖设置前快照';
  if (reason === 'before-import') return '导入恢复前快照';
  if (reason === 'before-rollback') return '回滚前快照';
  return '本地安全快照';
};

const handleRollbackBackup = async (backupId: string) => {
  const res = await cloudSyncStore.rollbackToBackup(backupId);
  if (res.ok) message.success(res.message);
  else message.error(res.message);
};

const advancedTabs: Array<{ id: 'supabase' | 'webdav' | 'github'; label: string }> = [
  { id: 'supabase', label: '自建口令节点' },
  { id: 'webdav', label: 'WebDAV' },
  { id: 'github', label: 'GitHub 私有云' }
];

const webdavPresets = [
  { name: '坚果云', url: 'https://dav.jianguoyun.com/dav/' },
  { name: 'InfiniCLOUD', url: 'https://jura.teracloud.jp/dav/' },
  { name: 'Alist / 自定义', url: 'https://' }
];

const maskCode = (code: string): string => {
  if (!code || code.length <= 6) return '••••••';
  return `${code.slice(0, 6)}••••${code.slice(-2)}`;
};

const openCustomSupabasePanel = () => {
  showAdvanced.value = true;
  activeAdvancedTab.value = 'supabase';
};

const formatActionFeedback = (res: {
  ok: boolean;
  message: string;
  errorInfo?: ClassifiedSyncError;
}) => {
  if (res.ok) {
    latestActionError.value = null;
    showActionRawDetail.value = false;
    return res.message;
  }
  latestActionError.value = res.errorInfo || null;
  showActionRawDetail.value = false;
  if (res.errorInfo) {
    return `${res.errorInfo.title}：${res.errorInfo.reason}。${res.errorInfo.actionHint}`;
  }
  return res.message;
};

const handleOneTapGenerate = async () => {
  if (!cloudSyncStore.hasQuickSyncEndpoint) {
    message.warning('尚未配置免费云节点，请先在下方「极客进阶 → 自建口令节点」填入 Supabase 地址');
    openCustomSupabasePanel();
    return;
  }
  const res = await cloudSyncStore.enableQuickSyncWithCode();
  if (res.ok) {
    latestActionError.value = null;
    showSyncCode.value = true;
    message.success(`同步口令 ${res.syncCode} 已生成并同步成功！请复制保存好`, {
      duration: 5000
    });
  } else if (res.conflict || res.pendingHostConfirm) {
    showSyncCode.value = true;
    message.warning(res.message);
  } else {
    message.error(formatActionFeedback(res));
  }
};

const handleRestoreByCode = async () => {
  if (!cloudSyncStore.hasQuickSyncEndpoint) {
    message.warning('尚未配置免费云节点，请先在下方填入 Supabase 地址');
    openCustomSupabasePanel();
    return;
  }
  const rawInput = inputSyncCode.value;
  const res = await cloudSyncStore.enableQuickSyncWithCode(rawInput, {
    isManualRestore: true
  });
  if (res.pendingHostConfirm) {
    message.warning(res.message);
    return;
  }
  if (res.needsEmptyCloudConfirm) {
    dialog.warning({
      title: '云端没有这个口令的数据',
      content:
        '云端没有这个口令的数据，请检查是否输错。出于口令防穷举安全策略，新建云同步仅使用系统随机生成的 80 位高强度口令；如确定要新建同步，请点击下方「自动生成新口令并创建」。',
      positiveText: '自动生成新口令并创建',
      negativeText: '返回检查',
      onPositiveClick: async () => {
        const created = await cloudSyncStore.enableQuickSyncWithCode();
        if (created.ok) {
          inputSyncCode.value = '';
          latestActionError.value = null;
          showSyncCode.value = true;
          message.success(`已自动生成新口令 ${created.syncCode} 并创建同步，请妥善保存`, {
            duration: 5000
          });
        } else if (created.conflict) {
          inputSyncCode.value = '';
          showSyncCode.value = true;
          message.warning(created.message);
        } else {
          message.error(formatActionFeedback(created));
        }
      }
    });
    return;
  }
  if (res.ok) {
    inputSyncCode.value = '';
    latestActionError.value = null;
    showSyncCode.value = true;
    message.success(res.message);
  } else if (res.conflict) {
    inputSyncCode.value = '';
    showSyncCode.value = true;
    message.warning(res.message);
  } else {
    message.error(formatActionFeedback(res));
  }
};

const handleCopySpecificSyncCode = async (rawCode: string) => {
  const code = String(rawCode || '').trim();
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    message.success(`已复制新口令 ${code}`);
  } catch {
    message.info(`新口令：${code}`);
  }
};

const openWebMigrationConfirmModal = (presetCode?: string) => {
  const code = String(presetCode || cloudSyncStore.prepareWebMigrationCode() || '').trim();
  if (!code) return;
  webMigrationDraftCode.value = code;
  webMigrationSavedChecked.value = false;
  showWebMigrationConfirmModal.value = true;
};

const closeWebMigrationConfirmModal = () => {
  showWebMigrationConfirmModal.value = false;
  webMigrationSavedChecked.value = false;
};

const confirmWebMigrationAndStart = async () => {
  const code = webMigrationDraftCode.value.trim();
  if (!code || !webMigrationSavedChecked.value || webMigrationSubmitting.value) return;
  webMigrationSubmitting.value = true;
  try {
    showWebMigrationConfirmModal.value = false;
    const res = await cloudSyncStore.migrateQuickSyncCodeToV3({
      webNewCodeConfirmed: true,
      preferredNewCode: code
    });
    showMigrationResultFeedback(res);
  } finally {
    webMigrationSubmitting.value = false;
  }
};

const showMigrationResultFeedback = (res: CloudSyncResult) => {
  if (res.pendingDeletionConfirm) {
    return;
  }
  if (res.pendingMigrationMismatch) {
    abandonPendingConfirmedChecked.value = false;
    showAbandonPendingForUpgradeModal.value = true;
    return;
  }
  if (res.needsWebCodeBackupConfirm && res.syncCode) {
    openWebMigrationConfirmModal(res.syncCode);
    return;
  }
  if (res.ok && res.syncCode) {
    latestActionError.value = null;
    showSyncCode.value = true;
    dialog.success({
      title: '高强度 v3 新口令升级完成',
      content: `你的新同步口令为：${res.syncCode}\n\n请务必复制或到其他设备重新输入此新口令（旧记录已安全覆盖为“已迁移”空标记）。`,
      positiveText: '复制新口令',
      onPositiveClick: () => handleCopySpecificSyncCode(res.syncCode!)
    });
    return;
  }
  if (res.waitingForNetwork || res.pendingHostConfirm) {
    message.warning(res.message);
    return;
  }
  const recoveryCode = res.syncCode || res.pendingMigrationCode;
  if (recoveryCode) {
    if (res.localApplyFailed || res.migrated) {
      showSyncCode.value = true;
    }
    latestActionError.value = res.errorInfo || null;
    showActionRawDetail.value = false;
    dialog.warning({
      title: res.localApplyFailed
        ? '新口令已切换生效，请复制保存并重试同步'
        : '升级未全部完成 · 请复制保留新口令',
      content: `${formatActionFeedback(res)}\n\n本次生成的 80 位新口令为：${recoveryCode}\n\n请先复制妥善保存，随后可直接点击继续升级或立即同步。`,
      positiveText: '复制新口令',
      negativeText: '关闭',
      onPositiveClick: () => handleCopySpecificSyncCode(recoveryCode)
    });
    return;
  }
  message.error(formatActionFeedback(res));
};

const confirmAbandonPendingAndUpgrade = async () => {
  if (!abandonPendingConfirmedChecked.value || cloudSyncStore.syncing) return;
  showAbandonPendingForUpgradeModal.value = false;
  abandonPendingConfirmedChecked.value = false;
  const res = await cloudSyncStore.migrateQuickSyncCodeToV3({
    abandonMismatchedPending: true
  });
  showMigrationResultFeedback(res);
};

const handleResumePendingMigration = async () => {
  if (cloudSyncStore.hasMismatchedPendingMigration) {
    abandonPendingConfirmedChecked.value = false;
    showAbandonPendingForUpgradeModal.value = true;
    return;
  }
  if (!hasSecureSecretPersistence && cloudSyncStore.pendingMigrationCode && cloudSyncStore.pendingMigrationMatchesCurrentCode) {
    openWebMigrationConfirmModal(cloudSyncStore.pendingMigrationCode);
    return;
  }
  const res = await cloudSyncStore.migrateQuickSyncCodeToV3();
  showMigrationResultFeedback(res);
};

const handleUpgradeQuickSyncToV3 = () => {
  if (cloudSyncStore.hasMismatchedPendingMigration) {
    abandonPendingConfirmedChecked.value = false;
    showAbandonPendingForUpgradeModal.value = true;
    return;
  }
  if (!hasSecureSecretPersistence) {
    openWebMigrationConfirmModal();
    return;
  }
  dialog.warning({
    title: '升级至 80 位高强度 v3 同步口令',
    content:
      '系统将随机生成全新的 80 位同步口令（PBKDF2 60 万轮 + HKDF），先把合并后的全部数据写入新记录并回读解密确认，再用 CAS 把旧记录覆盖为空的“已迁移”标记。升级后其他仍绑定旧口令的设备会停止上传并提示输入新口令，请在新设备改用新口令恢复。',
    positiveText: '立即生成新口令并迁移',
    negativeText: '暂不迁移',
    onPositiveClick: async () => {
      const res = await cloudSyncStore.migrateQuickSyncCodeToV3();
      showMigrationResultFeedback(res);
    }
  });
};

const handleCopySyncCode = async () => {
  const code = config.quick.syncCode;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    message.success(`口令 ${code} 已复制，可发给自己微信备忘或在新手机粘贴恢复`);
  } catch {
    message.info(`你的同步口令是：${code}`);
  }
};

let activeQrStream: MediaStream | null = null;
let qrScanTimer: number | null = null;
let qrDecodeCanvas: HTMLCanvasElement | null = null;
let qrBarcodeDetector: any = null;

const hideSyncQr = () => {
  showSyncQr.value = false;
  syncQrDataUrl.value = '';
};

const toggleSyncQrDisplay = async () => {
  if (showSyncQr.value) {
    hideSyncQr();
    return;
  }
  const code = config.quick.syncCode;
  if (!code) return;
  try {
    const payload = encodeSyncCodeQrPayload(code);
    syncQrDataUrl.value = await QRCode.toDataURL(payload, { width: 220, margin: 2 });
    showSyncQr.value = true;
  } catch (err: any) {
    message.error(err?.message || '生成本地二维码失败');
  }
};

const stopQrScannerCamera = () => {
  if (qrScanTimer !== null) {
    window.clearInterval(qrScanTimer);
    qrScanTimer = null;
  }
  if (activeQrStream) {
    try {
      activeQrStream.getTracks().forEach((track) => track.stop());
    } catch {
      // ignore
    }
    activeQrStream = null;
  }
  if (qrVideoRef.value) {
    try {
      qrVideoRef.value.srcObject = null;
    } catch {
      // ignore
    }
  }
};

const closeQrScannerModal = () => {
  stopQrScannerCamera();
  qrScannerStatusText.value = '';
  showQrScannerModal.value = false;
};

const handleDecodedQrText = (rawText: string) => {
  const parsed = parseSyncCodeQrPayload(rawText, validateSyncCode);
  if (!parsed.valid || !parsed.code) {
    message.error(parsed.reason || '二维码格式不正确：仅支持 XPNW-SYNC:v1:<口令>');
    return;
  }
  const scannedCode = parsed.code;
  dialog.warning({
    title: '确认导入扫码获取的同步口令',
    content: `已识别同步口令：${scannedCode}\n\n确认导入此口令并从云端拉取/合并数据吗？`,
    positiveText: '确认导入',
    negativeText: '取消',
    onPositiveClick: async () => {
      inputSyncCode.value = scannedCode;
      await handleRestoreByCode();
    }
  });
};

const scanVideoFrameOnce = async () => {
  const video = qrVideoRef.value;
  if (!video || !showQrScannerModal.value || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    return;
  }
  try {
    if (qrBarcodeDetector) {
      const codes = await qrBarcodeDetector.detect(video);
      const firstVal = codes?.find((c: any) => typeof c?.rawValue === 'string' && c.rawValue.trim())?.rawValue;
      if (firstVal) {
        closeQrScannerModal();
        handleDecodedQrText(firstVal);
        return;
      }
    }
  } catch {
    qrBarcodeDetector = null;
  }

  try {
    if (!qrDecodeCanvas) {
      qrDecodeCanvas = document.createElement('canvas');
    }
    qrDecodeCanvas.width = video.videoWidth;
    qrDecodeCanvas.height = video.videoHeight;
    const ctx = qrDecodeCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight);
    const imgData = ctx.getImageData(0, 0, video.videoWidth, video.videoHeight);
    const decoded = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });
    if (decoded?.data) {
      closeQrScannerModal();
      handleDecodedQrText(decoded.data);
    }
  } catch {
    // ignore single frame failure
  }
};

const triggerQrImagePick = () => {
  qrImageInputRef.value?.click();
};

const handleQrImageFileSelected = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('图片加载失败'));
        el.src = objectUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        message.error('当前环境不支持读取图片画布');
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
      if (!decoded?.data) {
        message.warning('未在所选图片中识别到有效同步二维码');
        return;
      }
      closeQrScannerModal();
      handleDecodedQrText(decoded.data);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch (err: any) {
    message.error(err?.message || '识别图片二维码失败');
  }
};

const handleStartQrScan = async () => {
  if (!cloudSyncStore.hasQuickSyncEndpoint) {
    message.warning('尚未配置免费云节点，请先在下方填入 Supabase 地址');
    openCustomSupabasePanel();
    return;
  }
  hideSyncQr();

  const caps = getNativeCapabilities();
  if (isNativeShell && caps.supportsNativeQrScanner) {
    try {
      const res = await invokeAndroidAsync<{ canceled?: boolean; text?: string; error?: string }>(
        'scan-qr-code',
        {},
        120000
      );
      if (res?.canceled) return;
      if (res?.error) {
        message.warning(res.error);
        return;
      }
      if (res?.text) {
        handleDecodedQrText(res.text);
      }
    } catch (err: any) {
      message.error(err?.message || '调起原生相机扫码失败');
    }
    return;
  }

  qrScannerStatusText.value = '正在请求相机权限...';
  showQrScannerModal.value = true;
  await nextTick();

  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    qrScannerStatusText.value = '当前浏览器/WebView 不支持摄像头预览，可点击下方「从相册/图片识别」或手动粘贴口令';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    if (!showQrScannerModal.value) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    activeQrStream = stream;
    if (qrVideoRef.value) {
      qrVideoRef.value.srcObject = stream;
      await qrVideoRef.value.play().catch(() => {});
    }
    qrBarcodeDetector =
      typeof (window as any).BarcodeDetector === 'function'
        ? new (window as any).BarcodeDetector({ formats: ['qr_code'] })
        : null;
    qrScannerStatusText.value = '正在识别二维码...';
    qrScanTimer = window.setInterval(() => {
      void scanVideoFrameOnce();
    }, 200);
  } catch (err: any) {
    const errName = String(err?.name || '');
    if (/NotAllowed|Permission/i.test(errName)) {
      qrScannerStatusText.value = '未获得相机权限，请在系统设置中允许相机访问，或使用下方「从相册/图片识别」';
    } else if (/NotFound|DevicesNotFound/i.test(errName)) {
      qrScannerStatusText.value = '未检测到可用摄像头，请点击「从相册/图片识别」或直接粘贴口令';
    } else {
      qrScannerStatusText.value = `无法开启摄像头（${err?.message || errName || '未知错误'}），可改用图片识别或手动粘贴口令`;
    }
  }
};

const handleRestorePendingCodeDirectly = async () => {
  const code = String(cloudSyncStore.pendingMigrationCode || '').trim();
  if (!code) return;
  inputSyncCode.value = code;
  await handleRestoreByCode();
};

const openClearPendingModal = (disconnectAfter: boolean) => {
  clearModalDisconnectAfter.value = disconnectAfter;
  showDisconnectClearPendingModal.value = true;
};

const confirmResumeFromClearModal = () => {
  showDisconnectClearPendingModal.value = false;
  if (
    clearModalDisconnectAfter.value &&
    cloudSyncStore.isQuickSyncConfigured &&
    cloudSyncStore.pendingMigrationMatchesCurrentCode
  ) {
    void handleResumePendingMigration();
  }
};

const confirmDisconnectAndClearPending = async () => {
  showDisconnectClearPendingModal.value = false;
  if (clearModalDisconnectAfter.value) {
    cloudSyncStore.disconnectQuickSync({ clearPendingMigration: true });
    message.info('已清除待迁移口令并退出当前同步（本机数据已保留）');
  } else {
    await cloudSyncStore.abandonPendingMigration();
    message.info('已清除本地保留的待迁移新口令');
  }
};

const handleDisconnectQuickSync = () => {
  const pendingCode = String(cloudSyncStore.pendingMigrationCode || '').trim();
  if (!pendingCode) {
    cloudSyncStore.disconnectQuickSync();
    message.info('已退出当前同步口令（本机数据已保留）');
    return;
  }
  if (cloudSyncStore.hasMismatchedPendingMigration) {
    dialog.warning({
      title: '发现其他口令的待迁移新口令',
      content:
        '退出当前同步口令不会删除本设备保留的其他待迁移新口令；如果你确认要一并查看并清除它，请在下一步确认。',
      positiveText: '仅退出当前同步口令',
      negativeText: '查看并清除待迁移口令…',
      onPositiveClick: () => {
        cloudSyncStore.disconnectQuickSync();
        message.info('已退出当前同步口令（另存的待迁移新口令已保留）');
      },
      onNegativeClick: () => {
        openClearPendingModal(true);
      }
    });
    return;
  }
  dialog.warning({
    title: '检测到待完成的 80 位新口令升级',
    content:
      '当前设备还有未完成切换的新口令，建议优先点击「继续完成升级」，不要直接退出，以免失去新口令。确定仍要继续退出流程吗？',
    positiveText: '继续完成升级',
    negativeText: '仍要退出…',
    onPositiveClick: () => {
      void handleResumePendingMigration();
    },
    onNegativeClick: () => {
      openClearPendingModal(true);
    }
  });
};

const applyWebdavPreset = (url: string) => {
  config.webdav.serverUrl = url;
  cloudSyncStore.saveConfig();
};

const handleConfigChange = () => {
  cloudSyncStore.saveConfig();
};

const handleSaveAndTest = async (provider: SyncProvider) => {
  const prevProvider = config.provider;
  config.provider = provider;
  cloudSyncStore.saveConfig();
  const res = await cloudSyncStore.testConnection();
  if (!res.ok && provider !== 'quick') {
    config.provider = prevProvider;
    cloudSyncStore.saveConfig();
  }
  if (res.ok) {
    latestActionError.value = null;
    message.success(res.message);
  } else if (res.pendingHostConfirm) {
    message.warning(res.message);
  } else {
    message.error(formatActionFeedback(res));
  }
};

const handleConfirmPendingSyncHost = async () => {
  const res = await cloudSyncStore.confirmPendingSyncHost();
  if (res.ok) {
    message.success(res.message);
  } else {
    message.warning(res.message);
  }
};

const handleSaveAndSync = async (provider: SyncProvider) => {
  config.provider = provider;
  cloudSyncStore.saveConfig();
  await handleSyncNow();
};

const handleSyncNow = async () => {
  selectedPreviewStrategy.value = 'smart-merge';
  showPreviewDiff.value = false;
  const res = await cloudSyncStore.prepareSyncPreview();
  if (res.previewPending || res.pendingDeletionConfirm) {
    return;
  }
  if (res.ok) {
    latestActionError.value = null;
    message.success(res.message);
  } else if (res.conflict || res.pendingHostConfirm) message.warning(res.message);
  else if (res.waitingForNetwork || res.busy) message.info(res.message);
  else message.error(formatActionFeedback(res));
};

const handleRetrySync = async () => {
  const res = await cloudSyncStore.syncNow(false);
  if (res.pendingDeletionConfirm) return;
  if (res.ok) {
    latestActionError.value = null;
    message.success(res.message);
  } else if (res.conflict || res.pendingHostConfirm) message.warning(res.message);
  else if (res.waitingForNetwork || res.busy) message.info(res.message);
  else message.error(formatActionFeedback(res));
};

const handleConfirmPreviewSync = async () => {
  const res = await cloudSyncStore.confirmPendingSyncPreview(selectedPreviewStrategy.value);
  if (res.pendingDeletionConfirm) return;
  if (res.ok) message.success(res.message);
  else if (res.conflict) message.warning(res.message);
  else if (res.waitingForNetwork || res.busy) message.info(res.message);
  else message.error(formatActionFeedback(res));
};

const handleResolveConflict = async (strategy: ConflictResolutionStrategy) => {
  const res = await cloudSyncStore.resolvePendingConflict(strategy);
  if (res.pendingDeletionConfirm) return;
  if (res.ok) message.success(res.message);
  else message.error(formatActionFeedback(res));
};

const handleResolveDeletion = async (choice: 'keep' | 'approve') => {
  const res = await cloudSyncStore.resolvePendingRemoteDeletion(choice);
  if (res.migrated && (res.ok || res.syncCode || res.pendingMigrationCode)) {
    showMigrationResultFeedback(res);
    return;
  }
  if (res.ok) {
    latestActionError.value = null;
    message.success(res.message);
  } else if (res.pendingDeletionConfirm) {
    message.warning(res.message);
  } else if (res.conflict) {
    message.warning(res.message);
  } else if (res.waitingForNetwork || res.busy) {
    message.info(res.message);
  } else if (res.syncCode || res.pendingMigrationCode) {
    showMigrationResultFeedback(res);
  } else {
    message.error(formatActionFeedback(res));
  }
};

const handleUndoApprovedDeletion = async () => {
  const res = await cloudSyncStore.undoLastApprovedDeletion();
  if (res.ok) message.success(res.message);
  else message.error(res.message);
};

const formatConflictTime = (ts: number): string => {
  if (!ts) return '未知时间';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const saveTextBackupFile = async (filename: string, content: string, successLabel: string) => {
  if (isAndroid()) {
    try {
      const res = await invokeAndroidAsync<{ success?: boolean; path?: string }>(
        'save-text-file',
        { filename, content },
        15000
      );
      if (res?.success) {
        message.success(`${successLabel}已保存到：${res.path || filename}`, { duration: 4500 });
        return;
      }
    } catch {
      // fallback below
    }
  }

  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  message.success(`已导出${successLabel} ${filename}`);
};

const handleExportEncryptedJsonFile = async () => {
  try {
    const res = await cloudSyncStore.exportEncryptedBackupJsonString(backupPassphrase.value);
    if (!res.ok || !res.json) {
      message.warning(res.message);
      return;
    }
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}`;
    const filename = `xiaopang-music-encrypted-backup-${stamp}.json`;
    await saveTextBackupFile(filename, res.json, 'AES-256 加密备份');
  } catch (err: any) {
    message.error(`导出加密备份失败：${err?.message || '未知错误'}`);
  }
};

const handleExportJsonFile = async () => {
  try {
    const jsonStr = await cloudSyncStore.exportBackupJsonString();
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}`;
    const filename = `xiaopang-music-backup-${stamp}.json`;
    await saveTextBackupFile(filename, jsonStr, '备份文件');
  } catch (err: any) {
    message.error(`导出失败：${err?.message || '未知错误'}`);
  }
};

const handleCopyBackupJson = async () => {
  try {
    const jsonStr = await cloudSyncStore.exportBackupJsonString();
    await navigator.clipboard.writeText(jsonStr);
    message.success('备份已复制！直接发到微信「文件传输助手」，新手机粘贴即可一键恢复', {
      duration: 4500
    });
  } catch {
    message.error('复制失败，请点击「导出文件」');
  }
};

const triggerFileImport = async () => {
  if (isAndroid()) {
    try {
      const picked = await invokeAndroidAsync<{ name?: string; content?: string } | null>(
        'pick-text-file',
        { accept: 'application/json' },
        60000
      );
      if (picked && picked.content) {
        const res = await cloudSyncStore.importBackupJsonString(
          picked.content,
          importMode.value,
          backupPassphrase.value
        );
        if (res.ok) message.success(res.message);
        else if (res.needsPassphrase) message.warning(res.message);
        else message.error(res.message);
      }
      return;
    } catch {
      // fallback
    }
  }
  fileInputRef.value?.click();
};

const handleFileSelected = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const res = await cloudSyncStore.importBackupJsonString(
      text,
      importMode.value,
      backupPassphrase.value
    );
    if (res.ok) message.success(res.message);
    else if (res.needsPassphrase) message.warning(res.message);
    else message.error(res.message);
  } catch (err: any) {
    message.error(`读取文件失败：${err?.message || '未知错误'}`);
  } finally {
    input.value = '';
  }
};

const handleImportPasted = async () => {
  const res = await cloudSyncStore.importBackupJsonString(
    pastedJson.value,
    importMode.value,
    backupPassphrase.value
  );
  if (res.ok) {
    message.success(res.message);
    pastedJson.value = '';
    showPasteBox.value = false;
  } else if (res.needsPassphrase) {
    message.warning(res.message);
  } else {
    message.error(res.message);
  }
};

const handlePageVisibilityChange = () => {
  if (typeof document !== 'undefined' && document.hidden) {
    hideSyncQr();
    closeQrScannerModal();
  }
};

watch(
  () => config.quick.syncCode,
  () => {
    hideSyncQr();
  }
);

onMounted(() => {
  listeningStatsStore.refreshStats();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handlePageVisibilityChange);
  }
  tickTimer = window.setInterval(() => {
    nowTick.value = Date.now();
  }, 30000);
});

onDeactivated(() => {
  hideSyncQr();
  closeQrScannerModal();
});

onUnmounted(() => {
  hideSyncQr();
  closeQrScannerModal();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handlePageVisibilityChange);
  }
  if (tickTimer !== null) {
    window.clearInterval(tickTimer);
    tickTimer = null;
  }
});
</script>
