<template>
  <n-modal :show="Boolean(prompt) && !blocked" :z-index="100010" :mask-closable="false" :close-on-esc="false">
    <section v-if="prompt" class="update-card" role="dialog" aria-modal="true" aria-labelledby="update-prompt-title">
      <h2 id="update-prompt-title">{{ prompt.notice?.title || `发现新版本 v${prompt.version}` }}</h2>
      <div class="update-notes">
        <component v-for="(block, index) in notes" :is="block.type === 'heading' ? 'h3' : 'p'" :key="index">
          {{ block.type === 'bullet' ? '• ' : '' }}{{ block.text }}
        </component>
        <p v-if="!prompt.notice && !isNative">刷新页面以加载最新网页资源。</p>
        <button
          v-if="!prompt.notice && isRealAndroid && prompt.apkMirrorUrl && verifiedApkDownload(prompt) && !downloading && !saved"
          type="button"
          class="update-fallback"
          @click="installUpdate(true)"
        >备用下载（GitHub）</button>
        <p v-if="updateStatus" role="status">{{ updateStatus }}</p>
      </div>
      <div class="update-actions">
        <n-button v-if="prompt.notice" type="primary" @click="dismiss('seen')">知道了</n-button>
        <n-button v-else-if="saved" type="primary" @click="dismiss('later')">完成</n-button>
        <template v-else>
          <n-button v-if="!downloading" quaternary @click="dismiss('ignore')">忽略此版本</n-button>
          <n-button @click="dismiss('later')">稍后提醒</n-button>
          <n-button type="primary" :loading="downloading" @click="installUpdate()">立即更新</n-button>
        </template>
      </div>
    </section>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import { isLyricWindow, isNative, isRealAndroid } from '@/utils';
import { invokeAndroidAsync, registerAndroidBackHandler } from '@/utils/androidBridge';
import { ONBOARDING_STATE_EVENT } from '@/utils/announcementPolicy';
import { fetchRemoteRelease, localAnnouncementVisible, manualRemoteRelease, verifiedApkDownload, type RemoteRelease } from '@/utils/remoteRelease';
import { parseSafeReleaseNotes } from '@/utils/safeReleaseNotes';
import { canCheckAutomatically, shouldPromptUpdate, UPDATE_CHECK_INTERVAL, UPDATE_SNOOZE_INTERVAL } from '@/utils/updatePromptPolicy';

import config from '../../../../package.json';

const LAST_CHECK = 'naiwa-release-last-check';
const IGNORED = 'naiwa-release-ignored';
const read = (key: string) => {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
};
const save = (key: string, value: string) => {
  try { localStorage.setItem(key, value); } catch { /* Restricted WebView storage. */ }
};
const route = useRoute();
const agreed = ref(Boolean(read('disclaimer_agreed_timestamp')));
const onboarding = ref(false);
const blocked = computed(() => !agreed.value || onboarding.value || localAnnouncementVisible.value);
const prompt = ref<RemoteRelease | null>(null);
const notes = computed(() => parseSafeReleaseNotes(prompt.value?.notice?.content ?? prompt.value?.notes));
let timer: number | undefined;
let pending: RemoteRelease | null = null;
let lastCheckInSession = 0;
let unregisterBack: (() => void) | undefined;

const atHome = () => route.path === '/' && !isLyricWindow.value;
const remindKey = (version: string) => `naiwa-release-remind:${version}`;
const noticeKey = (id: string) => `naiwa-release-notice:${id}`;
const lastCheck = () => Math.max(lastCheckInSession, Number(read(LAST_CHECK)) || 0);

function schedule() {
  window.clearTimeout(timer);
  if (blocked.value || prompt.value) return;
  const manual = manualRemoteRelease.value;
  if (manual) {
    manualRemoteRelease.value = null;
    if (shouldPromptUpdate({ remote: manual.version, local: config.version, manual: true, ignoredThrough: '', remindAt: 0, now: Date.now() })) {
      prompt.value = { ...manual, notice: undefined };
      return;
    }
  }
  if (!atHome()) return;
  const nextAt = pending
    ? (pending.notice ? 0 : Number(read(remindKey(pending.version))) || 0)
    : lastCheck() + UPDATE_CHECK_INTERVAL;
  const delay = Math.max(2500, nextAt - Date.now());
  timer = window.setTimeout(check, delay);
}

async function check() {
  if (blocked.value || prompt.value || !atHome()) return;
  const now = Date.now();
  if (!pending) {
    if (!canCheckAutomatically({
      home: atHome(), disclaimerAgreed: agreed.value, onboarding: onboarding.value,
      announcement: localAnnouncementVisible.value, lastCheck: lastCheck(), now
    })) {
      schedule();
      return;
    }
    lastCheckInSession = now;
    save(LAST_CHECK, String(now));
    pending = await fetchRemoteRelease();
  }
  if (blocked.value || prompt.value || !atHome()) return;
  const release = pending;
  pending = null;
  if (release?.notice && !read(noticeKey(release.notice.id))) {
    save(noticeKey(release.notice.id), '1');
    if (
      release.version &&
      shouldPromptUpdate({
        remote: release.version,
        local: config.version,
        ignoredThrough: read(IGNORED),
        remindAt: 0,
        now: Date.now()
      })
    ) {
      pending = { ...release, notice: undefined };
    }
    prompt.value = release;
    return;
  }
  if (release) {
    const versionOnly = { ...release, notice: undefined };
    const policy = {
      remote: release.version,
      local: config.version,
      ignoredThrough: read(IGNORED),
      remindAt: Number(read(remindKey(release.version))) || 0,
      now: Date.now()
    };
    if (shouldPromptUpdate(policy)) {
      prompt.value = versionOnly;
      return;
    }
    if (shouldPromptUpdate({ ...policy, remindAt: 0 })) pending = versionOnly;
  }
  schedule();
}

function dismiss(action: 'ignore' | 'later' | 'seen') {
  const current = prompt.value;
  if (!current) return;
  if (!current.notice && action === 'ignore') {
    const previous = read(IGNORED);
    if (!previous || shouldPromptUpdate({ remote: current.version, local: previous, manual: true, ignoredThrough: '', remindAt: 0, now: Date.now() })) {
      save(IGNORED, current.version);
    }
  }
  if (!current.notice && action === 'later') {
    save(remindKey(current.version), String(Date.now() + UPDATE_SNOOZE_INTERVAL));
  }
  prompt.value = null;
}

const downloading = ref(false);
const saved = ref(false);
const updateStatus = ref('');
watch(prompt, () => { saved.value = false; updateStatus.value = ''; });

async function installUpdate(useOriginal = false) {
  const current = prompt.value;
  if (!current || downloading.value) return;
  const download = isRealAndroid ? verifiedApkDownload(current, useOriginal) : null;
  if (download) {
    downloading.value = true;
    updateStatus.value = '正在下载并校验安装包，请保持应用打开。';
    try {
      const result = await invokeAndroidAsync<{ status: string }>('download-verified-update', download, 390000);
      if (current !== prompt.value) return;
      if (result?.status === 'saved') {
        saved.value = true;
        updateStatus.value = '文件和签名校验通过，请在文件管理的“下载”中打开安装包。';
        return;
      }
      if (result?.status !== 'unsupported') throw new Error('Download failed');
    } catch {
      if (current === prompt.value) updateStatus.value = '下载或校验失败，未保存安装包。请稍后重试。';
      return;
    } finally {
      downloading.value = false;
    }
  }
  dismiss('later');
  if (isNative) {
    window.AlgerAndroid?.openExternalUrl(current.releaseUrl);
  } else {
    window.location.reload();
  }
}

const onAgreement = () => { agreed.value = true; };
const onOnboarding = (event: Event) => {
  onboarding.value = Boolean((event as CustomEvent<{ active: boolean }>).detail?.active);
};

watch([blocked, prompt, manualRemoteRelease, () => route.path], schedule);
onMounted(() => {
  onboarding.value = Boolean((window as Window & { __xiaopangOnboardingActive?: boolean }).__xiaopangOnboardingActive);
  window.addEventListener('xiaopang-disclaimer-agreed', onAgreement);
  window.addEventListener(ONBOARDING_STATE_EVENT, onOnboarding);
  unregisterBack = registerAndroidBackHandler(() => {
    if (!prompt.value || blocked.value) return false;
    dismiss('later');
    return true;
  }, 109);
  schedule();
});
onBeforeUnmount(() => {
  window.clearTimeout(timer);
  window.removeEventListener('xiaopang-disclaimer-agreed', onAgreement);
  window.removeEventListener(ONBOARDING_STATE_EVENT, onOnboarding);
  unregisterBack?.();
});
</script>

<style scoped>
.update-card {
  width: min(430px, calc(100vw - 32px));
  padding: 22px;
  border-radius: 22px;
  background: #fffaf1;
  color: #352717;
  box-shadow: 0 18px 60px #16100a40;
}
html.dark .update-card { background: #1c1c22; color: #f4ede2; }
.update-card h2 { font-size: 21px; font-weight: 700; }
.update-notes { max-height: min(45vh, 320px); overflow: auto; margin-block: 14px 18px; overflow-wrap: anywhere; }
.update-notes p, .update-notes h3 { margin-bottom: 8px; }
.update-notes h3 { font-weight: 700; }
.update-fallback { margin-block: 6px; text-decoration: underline; text-underline-offset: 3px; }
.update-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
</style>
