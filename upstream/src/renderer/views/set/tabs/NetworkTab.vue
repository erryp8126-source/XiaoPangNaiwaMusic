<template>
  <!-- Android / iOS 原生端：内置本地直连代理 + 自定义 API 服务器 + 后台保活 -->
  <setting-section v-if="isAndroid" :title="isIOS ? 'iOS 接口与原生服务' : 'Android 接口与手机服务'">
    <setting-item
      title="音乐接口模式"
      description="默认使用手机内置本地代理直连音乐接口（无需额外服务器），也可随时切换为自建 NeteaseCloudMusicApi 地址"
    >
      <template #action>
        <n-radio-group v-model:value="androidCfg.mode" @update:value="handleSaveAndroidConfig">
          <n-radio value="local">内置本地代理</n-radio>
          <n-radio value="custom">自定义 API</n-radio>
        </n-radio-group>
      </template>
    </setting-item>

    <setting-item
      title="内置本地服务状态"
      :description="localStatusDesc"
    >
      <template #action>
        <div class="flex items-center gap-2">
          <n-tag :type="localStatus.running ? 'success' : 'error'" size="small" round>
            {{ localStatus.running ? '运行中' : '未启动' }}
          </n-tag>
          <s-btn :loading="testingApi" @click="testCurrentApi">测试连接</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      v-if="androidCfg.mode === 'custom'"
      title="自定义网易云 API 地址"
      description="填写自建或第三方 NeteaseCloudMusicApi 根地址，例如 https://your-api.example.com"
    >
      <template #action>
        <div class="flex items-center gap-2 w-full max-md:flex-col">
          <s-input
            v-model="androidCfg.customApiUrl"
            placeholder="https://your-ncm-api.example.com"
            width="w-[260px] max-md:w-full"
          />
          <s-btn variant="primary" @click="handleSaveAndroidConfig">保存</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      title="自定义音源解析接口（可选）"
      description="留空则使用手机内置多平台解析引擎（酷我 / 酷狗 / 咪咕 / GD音乐台 / 洛雪脚本）"
    >
      <template #action>
        <div class="flex items-center gap-2 w-full max-md:flex-col">
          <s-input
            v-model="androidCfg.customMusicApiUrl"
            placeholder="留空使用内置解析引擎"
            width="w-[260px] max-md:w-full"
          />
          <s-btn @click="handleSaveAndroidConfig">保存</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      v-if="nativeCapabilities.supportsBatteryOptimization"
      title="后台播放保活"
      description="将本应用加入系统电池优化白名单，防止熄屏后系统限制后台切歌与播放"
    >
      <template #action>
        <div class="flex items-center gap-2">
          <n-tag :type="ignoringBattery ? 'success' : 'warning'" size="small" round>
            {{ ignoringBattery ? '已允许后台运行' : '建议开启' }}
          </n-tag>
          <s-btn @click="requestBatteryWhitelist">去设置</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      v-else
      inline
      title="电池优化白名单"
      description="仅 Android 支持；iOS 已自动启用 AVAudioSession 后台音频播放与锁屏切歌"
    >
      <template #action>
        <div class="flex items-center gap-2 opacity-75">
          <n-tag size="small" round>仅 Android 支持</n-tag>
          <n-tag type="success" size="small" round>iOS 自动保活</n-tag>
        </div>
      </template>
    </setting-item>

    <setting-item
      title="本地音乐与下载管理"
      :description="
        isIOS
          ? '支持在 iPhone「文件」App 的「小庞奶娃音乐」目录导入 MP3/FLAC/M4A 本地歌曲，或管理离线下载'
          : '扫描手机存储中的本地歌曲，或查看/播放已下载的离线音乐'
      "
    >
      <template #action>
        <div class="flex items-center gap-2">
          <s-btn @click="router.push('/local-music')">本地音乐</s-btn>
          <s-btn @click="router.push('/downloads')">下载管理</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      v-if="selfHostedSupported"
      title="个人自托管曲库（Navidrome / WebDAV）"
      description="连接个人 NAS / Navidrome / Alist 私有音乐库，密码经系统 Keystore 加密存储，支持直连播放与导入歌单"
    >
      <template #action>
        <div class="flex items-center gap-2">
          <n-tag v-if="selfHostedServerCount > 0" type="info" size="small" round>
            已配 {{ selfHostedServerCount }} 个
          </n-tag>
          <s-btn @click="showSelfHostedModal = true">管理与浏览</s-btn>
        </div>
      </template>
    </setting-item>
  </setting-section>

  <self-hosted-library-modal
    v-if="selfHostedSupported"
    v-model:show="showSelfHostedModal"
    @servers-changed="handleSelfHostedServersChanged"
  />

  <!-- Web / iPhone Safari PWA 端：内置云端免费音乐接口，也支持自定义远程 API -->
  <setting-section v-if="!isNative" title="Web / Safari PWA 接口设置">
    <setting-item
      title="网易云音乐 API 地址"
      :description="`默认已内置云端接口 (${defaultWebApiUrl})，开箱即用无需填写；如需改用自建服务可在此覆盖（留空恢复默认）`"
    >
      <template #action>
        <div class="flex items-center gap-2 w-full max-md:flex-col">
          <s-input
            v-model="pwaApiUrl"
            :placeholder="`留空默认: ${defaultWebApiUrl}`"
            width="w-[260px] max-md:w-full"
          />
          <s-btn variant="primary" @click="savePwaApiConfig">保存</s-btn>
          <s-btn :loading="testingApi" @click="testPwaApi">测试连接</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      title="备用音源解析接口（可选）"
      description="留空默认复用上方云端多平台解析引擎（GD音乐台 / 酷我 / 网易云），也可填写自建解析地址"
    >
      <template #action>
        <div class="flex items-center gap-2 w-full max-md:flex-col">
          <s-input
            v-model="pwaMusicApiUrl"
            placeholder="留空使用默认云端解析"
            width="w-[260px] max-md:w-full"
          />
          <s-btn @click="savePwaApiConfig">保存</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      title="iPhone Safari 免签安装（PWA 模式）"
      description="在 iPhone Safari 中点击底部「分享按钮 ↑」→「添加到主屏幕」，即可生成桌面图标并全屏运行（免证书永不过期）"
    >
      <template #action>
        <n-tag type="info" size="small" round>支持 PWA</n-tag>
      </template>
    </setting-item>
  </setting-section>

  <!-- Electron 桌面端原有网络设置 -->
  <setting-section v-if="isElectron" :title="t('settings.sections.network')">
    <setting-item
      :title="t('settings.network.apiPort')"
      :description="t('settings.network.apiPortDesc')"
    >
      <s-input
        v-model="setData.musicApiPort"
        type="number"
        :min="1024"
        :max="65535"
        :step="1"
        width="w-[140px] max-md:w-32"
      />
    </setting-item>

    <setting-item
      :title="t('settings.network.proxy')"
      :description="t('settings.network.proxyDesc')"
    >
      <template #action>
        <div class="flex items-center gap-2">
          <n-switch v-model:value="setData.proxyConfig.enable">
            <template #checked>{{ t('common.on') }}</template>
            <template #unchecked>{{ t('common.off') }}</template>
          </n-switch>
          <s-btn @click="showProxyModal = true">{{ t('common.configure') }}</s-btn>
        </div>
      </template>
    </setting-item>

    <setting-item
      :title="t('settings.network.realIP')"
      :description="t('settings.network.realIPDesc')"
    >
      <template #action>
        <div class="flex items-center gap-2 max-md:flex-wrap">
          <n-switch v-model:value="setData.enableRealIP">
            <template #checked>{{ t('common.on') }}</template>
            <template #unchecked>{{ t('common.off') }}</template>
          </n-switch>
          <s-input
            v-if="setData.enableRealIP"
            v-model="setData.realIP"
            placeholder="realIP"
            width="w-[200px] max-md:w-full"
            @blur="validateAndSaveRealIP"
          />
        </div>
      </template>
    </setting-item>

    <proxy-settings
      v-model:show="showProxyModal"
      :config="proxyForm"
      @confirm="handleProxyConfirm"
    />
  </setting-section>
</template>

<script setup lang="ts">
import axios from 'axios';
import { computed, inject, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import SelfHostedLibraryModal from '@/components/library/SelfHostedLibraryModal.vue';
import ProxySettings from '@/components/settings/ProxySettings.vue';
import { isAndroid, isElectron, isIOS, isNative } from '@/utils';
import { isSelfHostedLibrarySupported, listSelfHostedServers } from '@/utils/selfHostedLibrary';
import {
  type AndroidServerConfig,
  getAndroidApiBaseUrl,
  getAndroidLocalAuthToken,
  getAndroidLocalServerUrl,
  getAndroidServerConfig,
  getNativeCapabilities,
  saveAndroidServerConfig
} from '@/utils/androidBridge';
import { getDefaultWebApiBaseUrl, isNativeLocalRequest } from '@/utils/request';

import { SETTINGS_DATA_KEY, SETTINGS_MESSAGE_KEY } from '../keys';
import SBtn from '../SBtn.vue';
import SettingItem from '../SettingItem.vue';
import SettingSection from '../SettingSection.vue';
import SInput from '../SInput.vue';

const { t } = useI18n();
const router = useRouter();
const setData = inject(SETTINGS_DATA_KEY)!;
const message = inject(SETTINGS_MESSAGE_KEY)!;

// ==================== Web / PWA 配置状态 ====================
const defaultWebApiUrl = getDefaultWebApiBaseUrl();
const pwaApiUrl = ref<string>(localStorage.getItem('alger_pwa_api_url') || '');
const pwaMusicApiUrl = ref<string>(localStorage.getItem('alger_pwa_music_api_url') || '');

const isSafePwaCustomApiUrl = (raw: string): boolean => {
  if (!raw) return true;
  if (raw.startsWith('/') && !raw.startsWith('//')) return !/[\s\r\n\0]/.test(raw);
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && Boolean(parsed.hostname);
  } catch {
    return false;
  }
};

const savePwaApiConfig = () => {
  const apiVal = pwaApiUrl.value.trim().replace(/\/+$/, '');
  const musicVal = pwaMusicApiUrl.value.trim().replace(/\/+$/, '');
  if (!isSafePwaCustomApiUrl(apiVal) || !isSafePwaCustomApiUrl(musicVal)) {
    message.error('自定义 API 地址仅支持 HTTPS 或同源相对路径，禁止明文 HTTP 或内嵌凭据');
    return;
  }
  if (apiVal) localStorage.setItem('alger_pwa_api_url', apiVal);
  else localStorage.removeItem('alger_pwa_api_url');
  if (musicVal) localStorage.setItem('alger_pwa_music_api_url', musicVal);
  else localStorage.removeItem('alger_pwa_music_api_url');
  message.success('PWA 接口配置已保存，刷新后即生效');
};

const testPwaApi = async () => {
  testingApi.value = true;
  try {
    const base = pwaApiUrl.value.trim().replace(/\/+$/, '') || defaultWebApiUrl;
    const res = await axios.get(`${base}/health`, { timeout: 8000 });
    if (res.status === 200) {
      message.success(`云端接口连接正常 (${base})`);
    } else {
      message.warning(`响应异常: HTTP ${res.status}`);
    }
  } catch (e: any) {
    message.error(`连接失败: ${e?.message || '请检查网络或确认云端接口已部署'}`);
  } finally {
    testingApi.value = false;
  }
};

// ==================== Android 配置状态 ====================
const androidCfg = ref<AndroidServerConfig>(getAndroidServerConfig(true));
const localStatus = ref<{ running: boolean; port: number; hasAnonToken: boolean }>({
  running: true,
  port: androidCfg.value.localPort || 30488,
  hasAnonToken: false
});
const testingApi = ref(false);
const ignoringBattery = ref(false);
const nativeCapabilities = getNativeCapabilities();
const selfHostedSupported = isSelfHostedLibrarySupported();
const showSelfHostedModal = ref(false);
const selfHostedServerCount = ref(0);
const handleSelfHostedServersChanged = (count: number) => {
  selfHostedServerCount.value = Math.max(0, Number(count) || 0);
};
const refreshSelfHostedCount = async () => {
  if (!selfHostedSupported) return;
  try {
    const list = await listSelfHostedServers();
    selfHostedServerCount.value = list.length;
  } catch {
    // ignore
  }
};

const localStatusDesc = computed(() => {
  const activeUrl = getAndroidApiBaseUrl();
  const modeLabel = androidCfg.value.mode === 'custom' ? '当前使用自定义 API' : '当前使用内置本地代理';
  return `${modeLabel}: ${activeUrl}`;
});

const refreshAndroidStatus = () => {
  if (!isAndroid) return;
  try {
    androidCfg.value = getAndroidServerConfig(true);
    const raw = (window as any).AlgerAndroid?.getLocalServerStatus?.();
    if (raw) {
      localStatus.value = JSON.parse(raw);
    }
    ignoringBattery.value = Boolean((window as any).AlgerAndroid?.isIgnoringBatteryOptimizations?.());
  } catch (e) {
    console.error('读取 Android 服务状态失败:', e);
  }
};

const handleSaveAndroidConfig = () => {
  if (!isAndroid) return;
  if ([androidCfg.value.customApiUrl, androidCfg.value.customMusicApiUrl].some(value =>
    value?.trim() && (!/^https:\/\//i.test(value.trim()) || !isSafePwaCustomApiUrl(value.trim())))) {
    message.error('自定义接口请填写不含账号密码的 HTTPS 地址');
    return;
  }
  const saved = saveAndroidServerConfig({
    mode: androidCfg.value.mode,
    customApiUrl: androidCfg.value.customApiUrl?.trim() || '',
    customMusicApiUrl: androidCfg.value.customMusicApiUrl?.trim() || ''
  });
  androidCfg.value = saved;
  message.success('接口配置已保存并立即生效');
};

const testCurrentApi = async () => {
  testingApi.value = true;
  try {
    const base = getAndroidApiBaseUrl();
    const headers: Record<string, string> = {};
    if (isNativeLocalRequest({ baseURL: base }, getAndroidLocalServerUrl())) {
      const token = getAndroidLocalAuthToken();
      if (token) headers['X-Alger-Token'] = token;
    }
    const res = await axios.get(`${base}/search/default`, { timeout: 8000, headers });
    if (res.status === 200) {
      message.success(`连接成功 (${base})`);
    } else {
      message.warning(`响应异常: HTTP ${res.status}`);
    }
  } catch (e: any) {
    message.error(`连接失败: ${e?.message || '网络不可达'}`);
  } finally {
    testingApi.value = false;
    refreshAndroidStatus();
  }
};

const requestBatteryWhitelist = () => {
  if (!nativeCapabilities.supportsBatteryOptimization) return;
  (window as any).AlgerAndroid?.requestIgnoreBatteryOptimizations?.();
  setTimeout(refreshAndroidStatus, 1500);
};

onMounted(() => {
  refreshAndroidStatus();
  void refreshSelfHostedCount();
});

// ==================== Electron 原有逻辑 ====================
const showProxyModal = ref(false);
const proxyForm = ref({ protocol: 'http', host: '127.0.0.1', port: 7890 });

watch(
  () => setData.value.proxyConfig,
  (newVal) => {
    if (newVal) {
      proxyForm.value = {
        protocol: newVal.protocol || 'http',
        host: newVal.host || '127.0.0.1',
        port: newVal.port || 7890
      };
    }
  },
  { immediate: true, deep: true }
);

const handleProxyConfirm = async (proxyConfig: any) => {
  setData.value = {
    ...setData.value,
    proxyConfig: { enable: setData.value.proxyConfig?.enable || false, ...proxyConfig }
  };
  message.success(t('settings.network.messages.proxySuccess'));
};

const validateAndSaveRealIP = () => {
  const ipRegex = /^(\d{1,3}\.){3}\d{1,3}$/;
  if (!setData.value.realIP || ipRegex.test(setData.value.realIP)) {
    setData.value = { ...setData.value, realIP: setData.value.realIP, enableRealIP: true };
    if (setData.value.realIP) {
      message.success(t('settings.network.messages.realIPSuccess'));
    }
  } else {
    message.error(t('settings.network.messages.realIPError'));
    setData.value = { ...setData.value, realIP: '' };
  }
};

watch(
  () => setData.value.enableRealIP,
  (newVal) => {
    if (!newVal) {
      setData.value = { ...setData.value, realIP: '', enableRealIP: false };
    }
  }
);
</script>
