<template>
  <Teleport to="body">
    <div
      v-if="show"
      class="fixed inset-0 z-[999985] flex items-center justify-center p-4 bg-black/55 backdrop-blur-sm"
      @click.self="handleClose"
    >
      <div
        class="w-full max-w-[440px] max-h-[88vh] overflow-y-auto rounded-3xl bg-white dark:bg-[#131316] border border-slate-200/80 dark:border-white/[0.08] shadow-2xl p-5 text-slate-900 dark:text-[#FAFAFA]"
      >
        <!-- Header -->
        <div class="flex items-start justify-between gap-3 mb-4">
          <div class="flex items-center gap-2.5">
            <div
              class="w-9 h-9 rounded-2xl flex items-center justify-center text-white shadow-sm flex-shrink-0"
              :class="platform === 'bilibili' ? 'bg-pink-500' : 'bg-emerald-500'"
            >
              <i
                :class="platform === 'bilibili' ? 'ri-bilibili-line text-lg' : 'ri-qq-line text-lg'"
              ></i>
            </div>
            <div>
              <h3 class="text-base font-bold leading-snug">
                {{ platform === 'bilibili' ? '绑定 B 站（Bilibili）账号' : '绑定 QQ 音乐账号' }}
              </h3>
              <p class="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {{
                  platform === 'bilibili'
                    ? '独立扩展授权，不影响网易云主账号与本地歌单'
                    : useAndroidQqWebLogin
                      ? '通过独立官方网页完成登录，不影响网易云主账号与本地歌单'
                      : '请使用手机 QQ 扫码授权，不影响网易云主账号与本地歌单'
                }}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭"
            class="w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:text-zinc-400 dark:hover:bg-white/[0.08] transition-colors flex-shrink-0"
            @click="handleClose"
          >
            <i class="ri-close-line text-lg"></i>
          </button>
        </div>

        <!-- Android Official Isolated WebView Login (replaces blocked ptqrlogin polling) -->
        <div
          v-if="useAndroidQqWebLogin"
          data-testid="qq-web-login-panel"
          class="rounded-2xl bg-slate-50/90 dark:bg-[#1C1C22] border border-slate-200/70 dark:border-white/[0.06] p-4 flex flex-col items-center text-center space-y-3"
        >
          <div
            class="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400"
          >
            <i class="ri-shield-check-line text-3xl"></i>
          </div>

          <div class="space-y-1">
            <h4 class="text-sm font-bold text-slate-900 dark:text-[#FAFAFA]">
              打开 QQ 音乐官方网页登录
            </h4>
            <p class="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">
              将在隔离的官方登录页打开 y.qq.com，支持账号密码、手机 QQ 或微信完成官方验证。
            </p>
          </div>

          <div
            class="w-full rounded-xl bg-white dark:bg-[#131316] border border-slate-200/80 dark:border-white/[0.08] px-3 py-2.5 text-left space-y-1 text-[11px] text-slate-600 dark:text-zinc-300"
          >
            <p>1. 默认打开官方桌面登录页，点击网页右上角「登录」，使用左下角「密码登录」或另一台设备扫码</p>
            <p>2. 登录成功后顶部变绿提示「已检测到登录态」，点击右上角「完成绑定」即可自动核验并加密保存</p>
          </div>

          <button
            type="button"
            data-testid="qq-web-login-btn"
            :disabled="launchingWebLogin"
            class="w-full min-h-[44px] px-4 py-2.5 rounded-full text-xs font-bold bg-emerald-500 hover:bg-emerald-600 text-white shadow-sm disabled:opacity-60 active:scale-[0.99] transition-all flex items-center justify-center gap-2"
            @click="handleLaunchAndroidQqWebLogin"
          >
            <i
              :class="
                launchingWebLogin
                  ? 'ri-loader-4-line animate-spin text-base'
                  : 'ri-global-line text-base'
              "
            ></i>
            <span>{{ launchingWebLogin ? '正在等待官方登录页完成...' : '打开 QQ 音乐官方登录页' }}</span>
          </button>

          <p
            v-if="webLoginStatusHint"
            class="text-xs leading-relaxed"
            :class="
              webLoginTone === 'error'
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-slate-600 dark:text-zinc-300'
            "
          >
            {{ webLoginStatusHint }}
          </p>

          <p class="text-[11px] text-slate-500 dark:text-zinc-400">
            若仅需迁移公开歌单，也可在「我的 → 导入歌单」粘贴分享链接
          </p>
        </div>

        <!-- QR Container -->
        <div
          v-else
          class="rounded-2xl bg-slate-50/90 dark:bg-[#1C1C22] border border-slate-200/70 dark:border-white/[0.06] p-4 flex flex-col items-center"
        >
          <div
            class="relative w-44 h-44 rounded-2xl p-2.5 flex items-center justify-center shadow-sm"
            :class="
              modalActionState.showQrImage
                ? 'bg-white'
                : 'bg-white dark:bg-[#131316] border border-slate-200/80 dark:border-white/[0.08]'
            "
          >
            <!-- Scanned State: solid panel, NEVER overlaps visible QR image -->
            <div
              v-if="qrStatus === 'scanned'"
              class="w-full h-full flex flex-col items-center justify-center gap-2 text-emerald-600 dark:text-emerald-400 px-3 text-center"
            >
              <i class="ri-checkbox-circle-fill text-3xl"></i>
              <span class="text-xs font-semibold">已扫码</span>
            </div>

            <!-- Terminal / Error State: solid panel, NEVER overlaps visible QR image -->
            <div
              v-else-if="
                qrStatus === 'expired' ||
                qrStatus === 'rejected' ||
                qrStatus === 'risk_control' ||
                qrStatus === 'error'
              "
              class="w-full h-full flex flex-col items-center justify-center gap-2.5 px-3 text-center"
            >
              <i
                class="text-2xl"
                :class="
                  qrStatus === 'risk_control' || pollRejected403
                    ? 'ri-shield-keyhole-line text-rose-500'
                    : 'ri-refresh-line text-amber-500'
                "
              ></i>
              <span class="text-xs font-semibold text-slate-700 dark:text-zinc-200 leading-snug">
                {{ qrOverlayLabel || '二维码暂不可用' }}
              </span>
              <button
                v-if="modalActionState.showRefreshInTerminal"
                type="button"
                class="px-3 py-1.5 rounded-full text-xs font-semibold bg-amber-500 text-white hover:bg-amber-600 active:scale-95 transition-all"
                @click="loadQrCode"
              >
                重新获取二维码
              </button>
              <button
                v-else
                type="button"
                class="px-4 py-1.5 rounded-full text-xs font-semibold bg-slate-200 dark:bg-white/[0.1] text-slate-700 dark:text-zinc-200 hover:bg-slate-300 dark:hover:bg-white/[0.16] active:scale-95 transition-all"
                @click="handleClose"
              >
                关闭
              </button>
            </div>

            <!-- Android QQ Channel Check Gate (before first explicit waiting) -->
            <div
              v-else-if="modalActionState.showChannelChecking"
              class="flex flex-col items-center justify-center gap-2 text-slate-500 dark:text-zinc-400 text-center px-2"
            >
              <i class="ri-loader-4-line animate-spin text-2xl"></i>
              <span class="text-xs">正在检查 QQ 扫码通道…</span>
            </div>

            <!-- Active Waiting QR Image (only after channel verified on Android QQ) -->
            <img
              v-else-if="modalActionState.showQrImage && qrImgUrl"
              :src="qrImgUrl"
              :alt="platform === 'bilibili' ? 'B 站扫码登录二维码' : '手机 QQ 扫码登录二维码'"
              class="w-full h-full object-contain rounded-lg select-none"
            />

            <!-- Loading / Pending Placeholder -->
            <div
              v-else-if="loadingQr"
              class="flex flex-col items-center justify-center gap-2 text-slate-400"
            >
              <i class="ri-loader-4-line animate-spin text-2xl"></i>
              <span class="text-xs">
                {{ platform === 'qq' ? '正在检查 QQ 扫码通道…' : '正在生成二维码...' }}
              </span>
            </div>
            <div
              v-else
              class="flex flex-col items-center justify-center gap-2 text-slate-400 text-center px-2"
            >
              <i class="ri-qr-code-line text-2xl"></i>
              <span class="text-xs">{{ qrOverlayLabel || '二维码未就绪' }}</span>
            </div>
          </div>

          <!-- Clear QQ Mobile Scan Guide (only while valid QR is waiting & channel verified) -->
          <div
            v-if="modalActionState.showQqScanGuide"
            class="mt-3 w-full rounded-xl bg-emerald-50/90 dark:bg-emerald-500/10 border border-emerald-200/80 dark:border-emerald-400/25 px-3 py-2.5 text-left space-y-1"
          >
            <p class="text-xs font-semibold text-emerald-800 dark:text-emerald-300 leading-snug">
              {{ modalActionState.qqScanHeadline }}
            </p>
            <p class="text-[11px] font-medium text-amber-700 dark:text-amber-300 leading-snug">
              {{ modalActionState.qqScanWarning }}
            </p>
            <p class="text-[11px] text-slate-600 dark:text-zinc-300 leading-relaxed">
              {{ modalActionState.qqSameDeviceSteps }}
            </p>
            <p
              v-if="retryingSameQr"
              class="text-[11px] font-medium text-sky-700 dark:text-sky-300 pt-0.5"
            >
              {{ statusHint }}
            </p>
          </div>

          <!-- Single Concise Status Line (shown when not duplicating QQ waiting guide) -->
          <div v-else class="mt-3 space-y-1 text-center">
            <p class="text-xs font-medium text-slate-600 dark:text-zinc-300 leading-relaxed">
              {{ statusHint }}
            </p>
            <p
              v-if="secondaryHint"
              class="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed"
            >
              {{ secondaryHint }}
            </p>
          </div>

          <!-- Helper Buttons (hidden on deterministic poll 403 rejection) -->
          <div
            v-if="!modalActionState.hideHelperButtons"
            class="mt-3 flex flex-wrap items-center justify-center gap-2 w-full"
          >
            <button
              type="button"
              :disabled="!modalActionState.canSaveQr"
              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white dark:bg-[#131316] border border-slate-200 dark:border-white/[0.1] text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] disabled:opacity-50 disabled:pointer-events-none active:scale-95 transition-all"
              @click="handleSaveQr"
            >
              <i class="ri-download-2-line text-sm"></i>
              <span>{{ savingQr ? '保存中...' : '保存二维码到相册' }}</span>
            </button>

            <button
              type="button"
              :disabled="!modalActionState.canOpenClientApp"
              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border disabled:opacity-50 disabled:pointer-events-none active:scale-95 transition-all"
              :class="
                platform === 'bilibili'
                  ? 'bg-pink-50 dark:bg-pink-500/15 border-pink-200 dark:border-pink-400/30 text-pink-700 dark:text-pink-300'
                  : 'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-200 dark:border-emerald-400/30 text-emerald-700 dark:text-emerald-300'
              "
              @click="handleOpenClientApp"
            >
              <i class="ri-external-link-line text-sm"></i>
              <span>{{ modalActionState.openClientLabel }}</span>
            </button>

            <button
              type="button"
              :disabled="loadingQr"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs font-medium text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200 disabled:opacity-50 transition-colors"
              @click="loadQrCode"
            >
              <i class="ri-refresh-line text-sm"></i>
              <span>刷新</span>
            </button>
          </div>
        </div>

        <!-- Collapsible Advanced QQ Fallback (always default collapsed, never auto-expanded) -->
        <div
          v-if="platform === 'qq'"
          class="mt-3 rounded-2xl bg-slate-50/90 dark:bg-[#1C1C22] border border-slate-200/70 dark:border-white/[0.06] overflow-hidden"
        >
          <button
            type="button"
            class="w-full px-4 py-3 flex items-center justify-between text-left text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100/60 dark:hover:bg-white/[0.03] transition-colors"
            @click="showManualCookie = !showManualCookie"
          >
            <span class="flex items-center gap-1.5">
              <i class="ri-settings-3-line text-slate-400 dark:text-zinc-400"></i>
              <span>高级兼容：手动导入会话（仅限无法扫码时使用）</span>
            </span>
            <i
              :class="showManualCookie ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'"
              class="text-base text-slate-400"
            ></i>
          </button>

          <div
            v-if="showManualCookie"
            class="px-4 pb-4 space-y-2.5 border-t border-slate-200/60 dark:border-white/[0.06] pt-3"
          >
            <p class="text-[11px] leading-relaxed text-slate-500 dark:text-zinc-400">
              仅用于扫码通道不可用时的兼容核验；凭据提交后仅交由系统安全存储加密托管，绝不明文落盘或写入日志。
            </p>

            <textarea
              v-model="manualCookieInput"
              rows="3"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="请输入有效的 QQ 音乐网页会话内容"
              class="w-full rounded-xl p-2.5 text-xs bg-white dark:bg-[#131316] border border-slate-200 dark:border-white/[0.1] text-slate-800 dark:text-[#FAFAFA] placeholder:text-slate-400 focus:outline-none focus:border-emerald-500 dark:focus:border-[#FFC533]"
            ></textarea>

            <div class="flex items-center justify-end gap-2">
              <button
                type="button"
                :disabled="verifyingManualCookie"
                class="px-4 py-2 rounded-full text-xs font-semibold bg-emerald-500 hover:bg-emerald-600 text-white disabled:opacity-50 active:scale-95 transition-all"
                @click="handleSubmitManualQqCookie"
              >
                {{ verifyingManualCookie ? '正在核验...' : '校验并绑定' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { useMessage } from 'naive-ui';
import QRCode from 'qrcode';
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import {
  generateBilibiliQr,
  generateQqQr,
  pollBilibiliQr,
  pollQqQr,
  verifyQqProfile
} from '@/api/platformBind';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import {
  getNativeCapabilities,
  isAndroid,
  isIOSNativeEnv,
  launchAndroidQqWebLogin,
  registerAndroidBackHandler
} from '@/utils/androidBridge';
import { type BoundPlatformProfile, parseQqMusicCookieInput } from '@/utils/platformAuth';
import { launchExternalAppScheme, saveQrImageToGallery } from '@/utils/qrActions';
import {
  evaluateQqManualVerifyResponse,
  evaluateQqQrGenerateResponse,
  evaluateQqQrPollResponse,
  evaluateQqWebLoginResult,
  executePlatformBindOpenClientAction,
  executePlatformBindSaveQrAction,
  getPlatformBindModalActionState,
  QQ_POLL_NORMAL_INTERVAL_MS,
  type QqQrModalStatus,
  resolveQqQrPollTransition,
  shouldUseAndroidQqWebLogin
} from '@/utils/qqAuthUiState';

defineOptions({
  name: 'PlatformBindModal'
});

const props = defineProps<{
  show: boolean;
  platform: 'bilibili' | 'qq';
}>();

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void;
  (e: 'bound', payload: { platform: 'bilibili' | 'qq'; profile: BoundPlatformProfile }): void;
}>();

const message = useMessage();
const platformAccountsStore = usePlatformAccountsStore();

const isAndroidNative = (): boolean =>
  typeof window !== 'undefined' &&
  isAndroid() &&
  !isIOSNativeEnv() &&
  !(window as unknown as { electron?: unknown }).electron;

const loadingQr = ref(false);
const savingQr = ref(false);
const launchingWebLogin = ref(false);
const webLoginStatusHint = ref('');
const webLoginTone = ref<'info' | 'error'>('info');
const verifyingManualCookie = ref(false);
const showManualCookie = ref(false);
const manualCookieInput = ref('');
const qrImgUrl = ref('');
const qrSessionKey = ref('');
const qrStatus = ref<QqQrModalStatus>('loading');
const qrOverlayLabel = ref('');
const statusHint = ref('正在生成登录二维码...');
const secondaryHint = ref('');
const retryingSameQr = ref(false);
const qrChannelReady = ref(false);
const pollRejected403 = ref(false);

const useAndroidQqWebLogin = computed(() =>
  shouldUseAndroidQqWebLogin({
    platform: props.platform,
    isAndroidNative: isAndroidNative(),
    supportsNativeQqWebLogin: Boolean(getNativeCapabilities().supportsNativeQqWebLogin)
  })
);

const modalActionState = computed(() =>
  getPlatformBindModalActionState({
    platform: props.platform,
    show: props.show,
    qrStatus: qrStatus.value,
    hasQrImage: Boolean(qrImgUrl.value),
    savingQr: savingQr.value,
    qrChannelReady: qrChannelReady.value,
    pollRejected403: pollRejected403.value
  })
);

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let activePollNonce = 0;
let pollTransientRetries = 0;
let unregisterBackHandler: (() => void) | null = null;
let sessionNonce = 0;
let activeQqBindGenAtStart = 0;

const stopPolling = () => {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
};

const scheduleNextPoll = (currentNonce: number, delayMs: number = QQ_POLL_NORMAL_INTERVAL_MS) => {
  stopPolling();
  if (!props.show || currentNonce !== sessionNonce || !qrSessionKey.value) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollOnce(currentNonce);
  }, delayMs);
};

const cleanupBackHandler = () => {
  if (unregisterBackHandler) {
    unregisterBackHandler();
    unregisterBackHandler = null;
  }
};

const handleClose = () => {
  sessionNonce++;
  pollTransientRetries = 0;
  launchingWebLogin.value = false;
  webLoginStatusHint.value = '';
  webLoginTone.value = 'info';
  retryingSameQr.value = false;
  qrChannelReady.value = false;
  pollRejected403.value = false;
  secondaryHint.value = '';
  stopPolling();
  cleanupBackHandler();
  manualCookieInput.value = '';
  emit('update:show', false);
};

const handleLaunchAndroidQqWebLogin = async () => {
  if (launchingWebLogin.value || !props.show || !useAndroidQqWebLogin.value) return;
  const currentNonce = sessionNonce;
  const bindGenAtStart = platformAccountsStore.qqBindGeneration;

  launchingWebLogin.value = true;
  webLoginTone.value = 'info';
  webLoginStatusHint.value = '请在官方页面完成登录，然后点击右上角「完成绑定」';

  try {
    const rawResult = await launchAndroidQqWebLogin();
    if (
      !props.show ||
      props.platform !== 'qq' ||
      currentNonce !== sessionNonce ||
      platformAccountsStore.qqBindGeneration !== bindGenAtStart
    ) {
      return;
    }
    const outcome = evaluateQqWebLoginResult(rawResult);
    if (outcome.ok && outcome.profile && outcome.cookie) {
      applyQqBindResult(outcome.profile, outcome.cookie, currentNonce, bindGenAtStart, false);
      return;
    }
    if (outcome.cancelled) {
      webLoginTone.value = 'info';
      webLoginStatusHint.value = outcome.message;
      return;
    }
    webLoginTone.value = 'error';
    webLoginStatusHint.value = outcome.message;
    message.error(outcome.message);
  } finally {
    if (currentNonce === sessionNonce) {
      launchingWebLogin.value = false;
    }
  }
};

const applyQqBindResult = (
  profile: Omit<BoundPlatformProfile, 'boundAt'>,
  cookie: string,
  expectedNonce: number,
  expectedBindGen: number,
  fromQr: boolean
): boolean => {
  if (
    !props.show ||
    props.platform !== 'qq' ||
    expectedNonce !== sessionNonce ||
    platformAccountsStore.qqBindGeneration !== expectedBindGen
  ) {
    return false;
  }

  const bindRes = platformAccountsStore.bindQq(profile, cookie);
  if (!bindRes.ok) {
    const failMsg =
      bindRes.reason === 'secure_storage_write_failed'
        ? '系统安全存储写入失败，未能保存 QQ 授权，请稍后重试'
        : bindRes.reason === 'identity_mismatch'
          ? '核验账号信息不一致，未能完成绑定'
          : '未能保存 QQ 授权信息，请重试';
    if (fromQr) {
      qrStatus.value = 'error';
      qrOverlayLabel.value = '保存失败';
      statusHint.value = failMsg;
    }
    message.error(failMsg);
    return false;
  }

  const boundProfile: BoundPlatformProfile = platformAccountsStore.qqProfile || {
    ...profile,
    boundAt: Date.now()
  };
  if (bindRes.persisted) {
    message.success('QQ 音乐绑定成功（不影响网易云主账号）');
  } else {
    message.warning('QQ 授权已生效，但本地资料保存失败，下次启动可能需重新核验');
  }
  emit('bound', { platform: 'qq', profile: boundProfile });
  handleClose();
  return true;
};

const pollOnce = async (currentNonce: number) => {
  if (
    !props.show ||
    currentNonce !== sessionNonce ||
    !qrSessionKey.value ||
    activePollNonce === currentNonce
  ) {
    return;
  }
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return;
  }

  activePollNonce = currentNonce;
  const activePlatform = props.platform;
  const activeKey = qrSessionKey.value;
  const androidNative = isAndroidNative();

  try {
    if (activePlatform === 'bilibili') {
      const res: any = await pollBilibiliQr(activeKey);
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'bilibili') return;
      const body = res?.data || {};
      const status = String(body.status || 'error') as QqQrModalStatus;
      qrStatus.value = status;
      qrOverlayLabel.value = status === 'expired' ? '二维码已过期' : status === 'error' ? '状态查询失败' : '';
      statusHint.value = body.message || statusHint.value;

      if (status === 'confirmed' && body.cookie) {
        stopPolling();
        const profile: BoundPlatformProfile = {
          uid: String(body.profile?.uid || ''),
          nickname: String(body.profile?.nickname || '哔哩哔哩用户'),
          avatar: String(body.profile?.avatar || ''),
          isVip: Boolean(body.profile?.isVip),
          boundAt: Date.now()
        };
        platformAccountsStore.bindBilibili(profile, String(body.cookie));
        message.success('B 站账号绑定成功（不影响网易云主账号）');
        emit('bound', { platform: 'bilibili', profile });
        handleClose();
      } else if (status === 'expired' || status === 'error') {
        stopPolling();
      } else {
        scheduleNextPoll(currentNonce);
      }
      return;
    }

    let outcome;
    try {
      const res: any = await pollQqQr(activeKey, { androidLocalLoopbackOnly: androidNative });
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'qq') return;
      outcome = evaluateQqQrPollResponse(res, null, { isAndroidNative: androidNative });
    } catch (err: any) {
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'qq') return;
      outcome = evaluateQqQrPollResponse(null, err, { isAndroidNative: androidNative });
    }

    const transition = resolveQqQrPollTransition({
      outcome,
      isAndroidNative: androidNative,
      currentTransientRetries: pollTransientRetries,
      previousStatus: qrStatus.value,
      currentChannelReady: qrChannelReady.value
    });

    pollTransientRetries = transition.nextTransientRetries;
    retryingSameQr.value = transition.retryingSameQr;
    qrChannelReady.value = transition.channelReady;
    pollRejected403.value = transition.pollRejected403;
    qrStatus.value = transition.nextStatus;
    qrOverlayLabel.value = transition.nextOverlayLabel;
    statusHint.value = transition.nextMessage;
    secondaryHint.value = transition.nextSecondaryHint;

    if (transition.action === 'confirm' && outcome.profile && outcome.cookie) {
      stopPolling();
      applyQqBindResult(outcome.profile, outcome.cookie, currentNonce, activeQqBindGenAtStart, true);
    } else if (transition.action === 'retry_same_qr' || transition.action === 'continue') {
      scheduleNextPoll(currentNonce, transition.delayMs);
    } else {
      stopPolling();
    }
  } catch {
    if (currentNonce !== sessionNonce || !props.show) return;
    stopPolling();
    retryingSameQr.value = false;
    qrChannelReady.value = false;
    pollRejected403.value = false;
    secondaryHint.value = '';
    qrStatus.value = 'error';
    qrOverlayLabel.value = '状态查询失败';
    statusHint.value =
      activePlatform === 'qq'
        ? '扫码状态查询失败，请重新获取二维码'
        : '轮询 B 站扫码状态失败，请点击刷新重试';
  } finally {
    if (activePollNonce === currentNonce) {
      activePollNonce = 0;
    }
  }
};

const loadQrCode = async () => {
  const currentNonce = ++sessionNonce;
  activeQqBindGenAtStart = platformAccountsStore.qqBindGeneration;
  pollTransientRetries = 0;
  retryingSameQr.value = false;
  qrChannelReady.value = false;
  pollRejected403.value = false;
  secondaryHint.value = '';
  stopPolling();
  loadingQr.value = true;
  qrImgUrl.value = '';
  qrSessionKey.value = '';
  qrStatus.value = 'loading';
  qrOverlayLabel.value = '';
  statusHint.value =
    props.platform === 'bilibili'
      ? '正在获取 B 站登录二维码...'
      : isAndroidNative()
        ? '正在检查 QQ 扫码通道…'
        : '正在获取手机 QQ 登录二维码...';

  const activePlatform = props.platform;
  const androidNative = isAndroidNative();

  try {
    if (activePlatform === 'bilibili') {
      const res: any = await generateBilibiliQr();
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'bilibili') return;
      const payload = res?.data?.data || {};
      const key = String(payload.qrcode_key || '').trim();
      let img = String(payload.qrImg || '').trim();
      const rawUrl = String(payload.url || '').trim();
      if (!img && rawUrl) {
        img = await QRCode.toDataURL(rawUrl, { width: 240, margin: 2 });
      }
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'bilibili') return;
      if (!key || !img) {
        throw new Error(res?.data?.message || '获取 B 站二维码失败');
      }
      qrSessionKey.value = key;
      qrImgUrl.value = img;
      qrChannelReady.value = true;
      qrStatus.value = 'waiting';
      qrOverlayLabel.value = '';
      statusHint.value = '请使用哔哩哔哩 App 扫码，或保存图片后扫一扫';
      scheduleNextPoll(currentNonce);
      return;
    }

    let genOutcome;
    try {
      const res: any = await generateQqQr({ androidLocalLoopbackOnly: androidNative });
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'qq') return;
      genOutcome = evaluateQqQrGenerateResponse(res, null);
    } catch (err: any) {
      if (currentNonce !== sessionNonce || !props.show || props.platform !== 'qq') return;
      genOutcome = evaluateQqQrGenerateResponse(null, err);
    }

    if (!genOutcome.ok) {
      qrStatus.value = genOutcome.status;
      qrOverlayLabel.value = genOutcome.overlayLabel;
      statusHint.value = genOutcome.message;
      return;
    }

    qrSessionKey.value = genOutcome.qrsig;
    qrImgUrl.value = genOutcome.qrImg;
    qrChannelReady.value = !androidNative;
    qrStatus.value = 'waiting';
    qrOverlayLabel.value = '';
    statusHint.value = androidNative ? '正在检查 QQ 扫码通道…' : genOutcome.message;
    scheduleNextPoll(currentNonce);
  } catch (err: any) {
    if (currentNonce !== sessionNonce || !props.show) return;
    qrStatus.value = 'error';
    qrOverlayLabel.value = '二维码获取失败';
    statusHint.value =
      activePlatform === 'bilibili'
        ? err?.message || '获取 B 站二维码失败，请点击重试'
        : '获取手机 QQ 二维码失败，请点击重试';
  } finally {
    if (currentNonce === sessionNonce) {
      loadingQr.value = false;
    }
  }
};

const handleVisibilityResume = () => {
  if (typeof document === 'undefined' || !props.show || !qrSessionKey.value) {
    return;
  }
  if (document.visibilityState === 'hidden') {
    stopPolling();
    return;
  }
  if (document.visibilityState !== 'visible' || activePollNonce === sessionNonce) {
    return;
  }
  if (qrStatus.value === 'waiting' || qrStatus.value === 'scanned') {
    stopPolling();
    void pollOnce(sessionNonce);
  }
};

const handleSaveQr = async () => {
  await executePlatformBindSaveQrAction({
    getSnapshot: () => ({
      platform: props.platform,
      show: props.show,
      qrStatus: qrStatus.value,
      qrImgUrl: qrImgUrl.value,
      savingQr: savingQr.value,
      sessionNonce,
      qrChannelReady: qrChannelReady.value,
      pollRejected403: pollRejected403.value
    }),
    setSaving: (saving) => {
      savingQr.value = saving;
    },
    saveQr: saveQrImageToGallery,
    onSuccess: (msg) => message.success(msg),
    onError: (msg) => message.error(msg)
  });
};

const handleOpenClientApp = () => {
  executePlatformBindOpenClientAction({
    getSnapshot: () => ({
      platform: props.platform,
      show: props.show,
      qrStatus: qrStatus.value,
      qrImgUrl: qrImgUrl.value,
      savingQr: savingQr.value,
      qrChannelReady: qrChannelReady.value,
      pollRejected403: pollRejected403.value
    }),
    launchScheme: launchExternalAppScheme
  });
};

const handleSubmitManualQqCookie = async () => {
  if (verifyingManualCookie.value || !props.show || props.platform !== 'qq') return;
  const parsed = parseQqMusicCookieInput(manualCookieInput.value);
  if (!parsed.ok) {
    message.warning('请检查输入内容是否包含有效的 QQ 音乐会话字段');
    return;
  }

  const currentNonce = sessionNonce;
  const bindGenAtStart = platformAccountsStore.qqBindGeneration;
  const androidNative = isAndroidNative();

  verifyingManualCookie.value = true;
  try {
    let outcome;
    try {
      const res: any = await verifyQqProfile(parsed.normalizedCookie, {
        androidLocalLoopbackOnly: androidNative
      });
      outcome = evaluateQqManualVerifyResponse(res, null, {
        expectedUid: parsed.uid,
        fallbackCookie: parsed.normalizedCookie,
        isAndroidNative: androidNative
      });
    } catch (err: any) {
      outcome = evaluateQqManualVerifyResponse(null, err, {
        expectedUid: parsed.uid,
        fallbackCookie: parsed.normalizedCookie,
        isAndroidNative: androidNative
      });
    }

    if (
      !props.show ||
      props.platform !== 'qq' ||
      currentNonce !== sessionNonce ||
      platformAccountsStore.qqBindGeneration !== bindGenAtStart
    ) {
      return;
    }

    if (outcome.ok && outcome.profile && outcome.cookie) {
      const boundOk = applyQqBindResult(
        outcome.profile,
        outcome.cookie,
        currentNonce,
        bindGenAtStart,
        false
      );
      if (boundOk) {
        manualCookieInput.value = '';
      }
    } else {
      message.error(outcome.message);
    }
  } finally {
    verifyingManualCookie.value = false;
  }
};

watch(
  () => [props.show, props.platform] as const,
  ([visible]) => {
    cleanupBackHandler();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityResume);
    }
    if (visible) {
      showManualCookie.value = false;
      manualCookieInput.value = '';
      launchingWebLogin.value = false;
      webLoginStatusHint.value = '';
      webLoginTone.value = 'info';
      unregisterBackHandler = registerAndroidBackHandler(() => {
        handleClose();
        return true;
      }, 115);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityResume);
      }
      if (!useAndroidQqWebLogin.value) {
        void loadQrCode();
      } else {
        stopPolling();
      }
    } else {
      sessionNonce++;
      stopPolling();
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  sessionNonce++;
  stopPolling();
  cleanupBackHandler();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityResume);
  }
  manualCookieInput.value = '';
});
</script>
