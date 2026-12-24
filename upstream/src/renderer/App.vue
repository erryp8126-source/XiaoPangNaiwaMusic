<template>
  <div class="app-container h-full w-full" :class="{ mobile: isMobile, noElectron: !isElectron }">
    <n-config-provider
      :theme="theme === 'dark' ? darkTheme : lightTheme"
      :theme-overrides="naiveThemeOverrides"
    >
      <n-dialog-provider>
        <n-message-provider :container-style="{ zIndex: 100020 }">
          <router-view></router-view>
          <app-floating-toast />
          <disclaimer-modal />
          <onboarding-guide-modal />
          <release-announcement-modal />
          <update-prompt-modal v-if="!isElectron && !isLyricWindow" />
        </n-message-provider>
      </n-dialog-provider>
    </n-config-provider>
  </div>
</template>

<script setup lang="ts">
import { cloneDeep } from 'lodash';
import { darkTheme, type GlobalThemeOverrides, lightTheme } from 'naive-ui';
import { computed, nextTick, onBeforeUnmount, onMounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import { resolveTrustedAndroidLocalLoopbackConfig } from '@/api/platformBind';
import AppFloatingToast from '@/components/common/AppFloatingToast.vue';
import DisclaimerModal from '@/components/common/DisclaimerModal.vue';
import OnboardingGuideModal from '@/components/common/OnboardingGuideModal.vue';
import ReleaseAnnouncementModal from '@/components/common/ReleaseAnnouncementModal.vue';
import UpdatePromptModal from '@/components/common/UpdatePromptModal.vue';
import { registerCloudSyncToastSink, useCloudSyncStore } from '@/store/modules/cloudSync';
import { useListeningStatsStore } from '@/store/modules/listeningStats';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import { usePlayerStore } from '@/store/modules/player';
import { usePlayerCoreStore } from '@/store/modules/playerCore';
import { useSearchStore } from '@/store/modules/search';
import { useSettingsStore } from '@/store/modules/settings';
import { useUserStore } from '@/store/modules/user';
import { isAndroid, isElectron, isLyricWindow, isNative } from '@/utils';
import { dispatchAndroidBackHandlers, isIOSNativeEnv, onAndroidEvent } from '@/utils/androidBridge';
import { checkLoginStatus, ensureAndroidAuthRestoredSync } from '@/utils/auth';
import {
  registerPlaybackLocalImportNavigator,
  registerPlaybackSearchNavigator,
  registerPlaybackToastSink
} from '@/utils/playbackFeedback';
import { scheduleAndroidQqAutoRecovery } from '@/utils/qqAuthUiState';
import { showFloatingToast } from '@/utils/shortcutToast';

import { initAudioListeners, initMusicHook } from './hooks/MusicHook';
import { audioService } from './services/audioService';
import {
  consumeCrashedWebLxSourceAndDisable,
  initLxMusicRunner,
  registerLxWebCrashGuardHandler
} from './services/LxMusicSourceRunner';
import { isMobile } from './utils';
import { useAppShortcuts } from './utils/appShortcuts';

const { locale } = useI18n();
const settingsStore = useSettingsStore();
const listeningStatsStore = useListeningStatsStore();
const cloudSyncStore = useCloudSyncStore();
const playerStore = usePlayerStore();
const playerCoreStore = usePlayerCoreStore();
const userStore = useUserStore();
const router = useRouter();

// 监听语言变化
watch(
  () => settingsStore.setData.language,
  (newLanguage) => {
    if (newLanguage && newLanguage !== locale.value) {
      locale.value = newLanguage;
    }
  },
  { immediate: true }
);

const theme = computed(() => {
  return settingsStore.theme;
});

const lightThemeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: '#E89200',
    primaryColorHover: '#F5A623',
    primaryColorPressed: '#CC7B00',
    primaryColorSuppl: '#FFB81C',
    infoColor: '#0EA5E9',
    infoColorHover: '#38BDF8',
    successColor: '#E89200',
    borderRadius: '14px',
    borderRadiusSmall: '10px',
    bodyColor: '#F6FAFD',
    cardColor: 'rgba(255, 255, 255, 0.92)',
    modalColor: '#FFFFFF',
    popoverColor: '#FFFFFF',
    textColorBase: '#1E293B',
    textColor1: '#1E293B',
    textColor2: '#475569',
    textColor3: '#94A3B8'
  },
  Button: {
    borderRadiusMedium: '12px',
    borderRadiusSmall: '10px',
    fontWeight: '600'
  },
  Input: {
    borderRadius: '12px',
    color: '#F8FAFC',
    colorFocus: '#FFFFFF',
    border: '1px solid #CBD5E1',
    textColor: '#0F172A'
  },
  Switch: {
    railColor: '#CBD5E1',
    railColorActive: '#D97706',
    buttonColor: '#FFFFFF',
    boxShadowFocus: '0 0 0 2px rgba(217, 119, 6, 0.25)'
  },
  Radio: {
    textColor: '#0F172A',
    dotColorActive: '#D97706',
    boxShadowActive: 'inset 0 0 0 1px #D97706'
  },
  Select: {
    peers: {
      InternalSelection: {
        borderRadius: '12px',
        color: '#F8FAFC',
        border: '1px solid #CBD5E1',
        textColor: '#0F172A'
      }
    }
  },
  Tabs: {
    tabBorderRadius: '12px',
    colorSegment: '#EAF3FA',
    tabColorSegment: '#FFFFFF',
    tabTextColorActiveSegment: '#E89200',
    tabTextColorActiveLine: '#E89200',
    barColor: '#E89200'
  },
  Slider: {
    fillColor: '#F59E0B',
    fillColorHover: '#E89200',
    dotBorderActive: '2px solid #F59E0B'
  },
  Tag: {
    borderRadius: '9999px'
  },
  Drawer: {
    color: '#F6FAFD'
  }
};

const darkThemeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: '#FFC533',
    primaryColorHover: '#FFD35C',
    primaryColorPressed: '#E89E00',
    primaryColorSuppl: '#FFB800',
    infoColor: '#38BDF8',
    successColor: '#FFC533',
    borderRadius: '14px',
    borderRadiusSmall: '10px',
    bodyColor: '#09090B',
    cardColor: '#131316',
    modalColor: '#131316',
    popoverColor: '#131316',
    textColorBase: '#FAFAFA',
    textColor1: '#FAFAFA',
    textColor2: '#A1A1AA',
    textColor3: '#71717A'
  },
  Button: {
    borderRadiusMedium: '12px',
    borderRadiusSmall: '10px',
    fontWeight: '600',
    textColorPrimary: '#1E1404',
    textColorHoverPrimary: '#1E1404',
    textColorPressedPrimary: '#1E1404',
    textColorFocusPrimary: '#1E1404'
  },
  Input: {
    borderRadius: '12px',
    color: '#1C1C22',
    colorFocus: '#1C1C22',
    border: '1px solid rgba(255, 255, 255, 0.08)',
    borderHover: '1px solid rgba(255, 197, 51, 0.5)',
    borderFocus: '1px solid #FFC533',
    boxShadowFocus: '0 0 0 2px rgba(255, 197, 51, 0.2)',
    textColor: '#FAFAFA'
  },
  Switch: {
    railColor: '#27272F',
    railColorActive: '#F59E0B',
    buttonColor: '#FFFFFF',
    boxShadowFocus: '0 0 0 2px rgba(255, 197, 51, 0.25)'
  },
  Radio: {
    textColor: '#FAFAFA',
    dotColorActive: '#FFC533',
    boxShadowActive: 'inset 0 0 0 1px #FFC533'
  },
  Select: {
    peers: {
      InternalSelection: {
        borderRadius: '12px',
        color: '#1C1C22',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        borderHover: '1px solid rgba(255, 197, 51, 0.5)',
        borderActive: '1px solid #FFC533',
        textColor: '#FAFAFA'
      }
    }
  },
  Tabs: {
    tabBorderRadius: '12px',
    colorSegment: '#131316',
    tabColorSegment: '#1C1C22',
    tabTextColorActiveSegment: '#FFC533',
    tabTextColorActiveLine: '#FFC533',
    barColor: '#FFC533'
  },
  Slider: {
    fillColor: '#FFC533',
    fillColorHover: '#FFD35C',
    dotBorderActive: '2px solid #FFC533'
  },
  Tag: {
    borderRadius: '9999px'
  },
  Drawer: {
    color: '#131316'
  }
};

const naiveThemeOverrides = computed(() =>
  theme.value === 'dark' ? darkThemeOverrides : lightThemeOverrides
);

if (isAndroid) {
  // 播放页已有 24px 边距。部分机型的系统返回区会覆盖端点，额外保留至少 12px。
  document.documentElement.style.setProperty(
    '--player-seek-gutter',
    'clamp(12px, var(--side-gesture-inset, 0px) - 12px, 24px)'
  );

  // 同步系统状态栏与导航栏图标颜色（沉浸黑胶首页强制深底亮图标）
  watch(
    () => [
      settingsStore.theme,
      playerStore.musicFull,
      settingsStore.isMobile,
      settingsStore.homeDisplayMode,
      router.currentRoute.value.path
    ],
    ([currentTheme, isFull, mobileFlag, homeMode, currentPath]) => {
      try {
        const isImmersiveHome =
          Boolean(mobileFlag) && currentPath === '/' && homeMode === 'immersive';
        (window as any).AlgerAndroid?.setStatusBarStyle?.(
          currentTheme === 'dark' || Boolean(isFull) || isImmersiveHome
        );
      } catch {
        // ignore
      }
    },
    { immediate: true }
  );

  // 注册 Android 系统侧滑返回键逐层关闭栈：
  // 先关闭当前浮层，再返回上级路由。首页从随心听回到发现，只有发现页才退后台。
  window.__algerHandleBack = (): boolean => {
    if (dispatchAndroidBackHandlers()) {
      return true;
    }
    if (playerStore.playListDrawerVisible) {
      playerStore.setPlayListDrawerVisible(false);
      return true;
    }
    if (playerStore.musicFull) {
      playerStore.setMusicFull(false);
      return true;
    }
    if (router.currentRoute.value.path !== '/') {
      router.back();
      return true;
    }
    // 两个首页视图共用同一路由，只切换本次会话的视图，保留用户的启动偏好。
    if (settingsStore.isMobile && settingsStore.homeDisplayMode === 'immersive') {
      settingsStore.setHomeDisplayMode('classic');
      return true;
    }
    return false;
  };
}

// 监听字体变化并应用
watch(
  () => [settingsStore.setData.fontFamily, settingsStore.setData.fontScope],
  ([newFont, fontScope]) => {
    const appElement = document.body;
    if (newFont && fontScope === 'global') {
      appElement.style.fontFamily = newFont;
    } else {
      appElement.style.fontFamily = '';
    }
  }
);

const handleSetLanguage = (value: string) => {
  console.log('应用语言变更:', value);
  if (value) {
    locale.value = value;
  }
};

if (!isLyricWindow.value) {
  settingsStore.initializeSettings();
  settingsStore.initializeTheme();
  settingsStore.initializeSystemFonts();

  // 初始化登录状态 - 先从原生安全存储同步恢复 Cookie，再从 localStorage 恢复用户信息和登录类型
  ensureAndroidAuthRestoredSync();
  const loginInfo = checkLoginStatus();
  if (loginInfo.isLoggedIn) {
    if (loginInfo.user && !userStore.user) {
      userStore.setUser(loginInfo.user);
    }
    if (loginInfo.loginType && !userStore.loginType) {
      userStore.setLoginType(loginInfo.loginType);
    }
  }
}

handleSetLanguage(settingsStore.setData.language);

// 监听迷你模式状态
if (isElectron) {
  window.api.onLanguageChanged(handleSetLanguage);
  let previousRoute = '/';
  window.electron.ipcRenderer.on('mini-mode', (_, value) => {
    if (settingsStore.isMiniMode === value) return;
    settingsStore.setMiniMode(value);
    if (value) {
      previousRoute = router.currentRoute.value.fullPath;
      void router.replace('/mini');
    } else {
      void router.replace(previousRoute);
    }
  });
}

// 使用应用内快捷键
useAppShortcuts();

const handleVisibilityDrainFavorite = () => {
  if (isAndroid && document.visibilityState === 'visible') {
    void audioService.drainPendingNativeFavoriteActions();
  }
};

let cancelQqAutoRecovery: (() => void) | null = null;

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibilityDrainFavorite);
  if (cancelQqAutoRecovery) {
    cancelQqAutoRecovery();
    cancelQqAutoRecovery = null;
  }
});

onMounted(async () => {
  // 若 Android/iOS 原生服务已在后台播放（如从通知栏/悬浮窗重进 App），切勿先置 false 引起闪烁或状态误判
  let hasLiveNativeTrack = false;
  if (isAndroid) {
    try {
      const raw = (window as any).AlgerAndroid?.audioGetActiveTrack?.();
      if (raw) {
        const active = JSON.parse(raw);
        hasLiveNativeTrack = Boolean(active?.hasActiveTrack && active?.playing);
      }
    } catch {
      // ignore
    }
  }
  if (!hasLiveNativeTrack) {
    playerStore.setIsPlay(false);
  }
  if (isLyricWindow.value) {
    return;
  }
  listeningStatsStore.initWebFallbackTracking();
  cloudSyncStore.runAutoSyncOnLaunch();
  const offlineStore = useOfflineAvailabilityStore();
  offlineStore.ensureInitialized();

  registerPlaybackToastSink(showFloatingToast);
  registerCloudSyncToastSink(showFloatingToast);
  registerPlaybackSearchNavigator((keyword: string) => {
    const cleanKeyword = keyword.trim();
    if (!cleanKeyword) return;
    playerStore.setPlayListDrawerVisible(false);
    playerStore.setMusicFull(false);
    if (settingsStore.isMobile) {
      void router.push({ path: '/mobile-search-result', query: { keyword: cleanKeyword, type: '1' } });
    } else {
      const searchStore = useSearchStore();
      searchStore.searchType = 1;
      void router.push({ path: '/search-result', query: { keyword: cleanKeyword } });
    }
  });
  registerPlaybackLocalImportNavigator(() => {
    playerStore.setPlayListDrawerVisible(false);
    playerStore.setMusicFull(false);
    void router.push({
      path: '/library',
      query: { tab: 'local', autoScan: '1', ts: String(Date.now()) }
    });
  });

  // 检查网络状态，离线时自动跳转到统一音乐库离线视图
  if (offlineStore.isOffline) {
    console.log('检测到无网络连接，跳转到我的音乐库');
    router.push('/library?tab=downloaded');
  }

  // 监听网络状态变化，断网时不强制打断当前听歌，由顶部 OfflineBanner 提供一键直达离线音乐库

  // 初始化 MusicHook，注入 playerStore
  const applyWebLxCrashGuard = () => {
    const guardResult = consumeCrashedWebLxSourceAndDisable({
      lxMusicScripts: settingsStore.setData?.lxMusicScripts || [],
      activeLxMusicApiId: settingsStore.setData?.activeLxMusicApiId || null,
      enabledMusicSources: settingsStore.setData?.enabledMusicSources || [],
      applySettings: (patch) => {
        settingsStore.setSetData(patch);
      }
    });
    if (guardResult.disabled && guardResult.userMessage) {
      showFloatingToast(guardResult.userMessage, 'ri-error-warning-line', 4500);
    }
    return guardResult;
  };

  if (!isNative) {
    registerLxWebCrashGuardHandler(() => {
      const res = applyWebLxCrashGuard();
      return {
        disabled: res.disabled,
        userMessage: res.userMessage || undefined
      };
    });
    applyWebLxCrashGuard();
  }

  initMusicHook(playerStore);

  // 初始化用户自行导入并激活的落雪自定义音源（仅原生端启用，需在冷启动自动播放前就绪）
  const activeLxApiId = settingsStore.setData?.activeLxMusicApiId;
  if (isNative && activeLxApiId) {
    const lxMusicScripts = settingsStore.setData?.lxMusicScripts || [];
    const activeScript = lxMusicScripts.find((script: any) => script.id === activeLxApiId);
    if (activeScript && activeScript.script && activeScript.enabled !== false) {
      try {
        console.log('[App] 初始化激活的落雪音源:', activeScript.name);
        await initLxMusicRunner(activeScript.script, {
          scriptId: activeScript.id,
          scriptName: activeScript.name
        });
      } catch (error) {
        console.error('[App] 初始化落雪音源失败:', error);
      }
    }
  }

  // 初始化播放状态（冷启动续播 / 首次拉取首曲填充黑胶 / 按策略自动播放）
  await playerStore.initializePlayState();

  // 初始化音频设备变化监听器
  playerCoreStore.initAudioDeviceListener();

  // 如果有正在播放的音乐，则初始化音频监听器
  if (playerStore.playMusic && playerStore.playMusic.id) {
    // 使用 nextTick 确保 DOM 更新后再初始化
    await nextTick();
    initAudioListeners();
    if (isElectron) {
      window.api.sendSong(cloneDeep(playerStore.playMusic));
    }
  }

  audioService.releaseOperationLock();

  if (isAndroid) {
    void audioService.drainPendingNativeFavoriteActions();
    document.addEventListener('visibilitychange', handleVisibilityDrainFavorite);

    if (!isIOSNativeEnv()) {
      const platformAccountsStore = usePlatformAccountsStore();
      cancelQqAutoRecovery = scheduleAndroidQqAutoRecovery({
        isAndroidNative: () => Boolean(isAndroid && !isIOSNativeEnv() && !isElectron),
        isLocalLoopbackReady: () => Boolean(resolveTrustedAndroidLocalLoopbackConfig()),
        recover: () => platformAccountsStore.recoverQqAccountIfNeeded()
      }).cancel;
    }
  }

  // 桌面小组件一键直达（每日推荐 / 私人FM / 我喜欢 / 搜索）与冷启动自动续播
  if (isAndroid) {
    const openDailyRecommendFromWidget = async () => {
      try {
        const [{ useRecommendStore }, { navigateToMusicList }] = await Promise.all([
          import('@/store/modules/recommend'),
          import('@/components/common/MusicListNavigator')
        ]);
        const recommendStore = useRecommendStore();
        await recommendStore.refreshIfStale();
        if (recommendStore.dailyRecommendSongs.length > 0) {
          navigateToMusicList(router, {
            type: 'dailyRecommend',
            name: '每日推荐',
            songList: recommendStore.dailyRecommendSongs,
            canRemove: false
          });
        } else {
          await router.push('/').catch(() => {});
        }
      } catch (err) {
        console.warn('[App] widget daily recommend failed:', err);
        await router.push('/').catch(() => {});
      }
    };

    const startPersonalFmFromWidget = async () => {
      try {
        const [{ getPersonalFM, getRecommendMusic }, { usePlaylistStore }] = await Promise.all([
          import('@/api/home'),
          import('@/store/modules/playlist')
        ]);
        const playlistStore = usePlaylistStore();
        let fmSongs: any[] = [];
        try {
          const res = await getPersonalFM();
          if (Array.isArray(res.data?.data) && res.data.data.length > 0) {
            fmSongs = res.data.data;
          }
        } catch {
          // fallback below
        }

        if (fmSongs.length === 0) {
          const recRes: any = await getRecommendMusic({ limit: 15 }).catch(() => null);
          const recList = recRes?.data?.result || recRes?.result || [];
          fmSongs = recList.map((item: any) => ({
            id: item.id,
            name: item.name,
            picUrl: item.picUrl || item.song?.album?.picUrl,
            ar: item.song?.artists || [],
            al: item.song?.album || {},
            dt: item.song?.duration || 0,
            song: item.song
          }));
        }

        if (fmSongs.length > 0) {
          const first = fmSongs[0];
          const normalized = {
            id: first.id,
            name: first.name,
            picUrl: first.al?.picUrl || first.album?.picUrl || first.picUrl || '',
            ar: first.artists || first.ar || [],
            al: first.al || first.album || {},
            source: 'netease' as const,
            song: first,
            ...first,
            playLoading: false
          };
          playlistStore.setPlayList([normalized], false, false);
          playerCoreStore.isFmPlaying = true;
          await playerCoreStore.handlePlayMusic(normalized, true);
          playerStore.setMusicFull(true);
        } else {
          await router.push('/').catch(() => {});
        }
      } catch (err) {
        console.warn('[App] widget personal FM failed:', err);
        await router.push('/').catch(() => {});
      }
    };

    const navigateFromWidget = (route: string) => {
      if (!route || typeof route !== 'string') return;
      if (playerStore.playListDrawerVisible) {
        playerStore.setPlayListDrawerVisible(false);
      }
      if (playerStore.musicFull) {
        playerStore.setMusicFull(false);
      }
      if (route === 'action:daily-recommend') {
        void openDailyRecommendFromWidget();
        return;
      }
      if (route === 'action:personal-fm') {
        void startPersonalFmFromWidget();
        return;
      }
      if (router.currentRoute.value.path !== route) {
        router.push(route).catch(() => {});
      }
    };

    const autoplayFromWidget = async () => {
      try {
        if (!playerStore.isPlay && playerStore.playMusic?.id) {
          await playerStore.setPlay({ ...playerStore.playMusic });
        }
      } catch (err) {
        console.warn('[App] widget autoplay failed:', err);
      }
    };

    onAndroidEvent('widget-navigate', (_evt: any, route: any) => {
      if (typeof route === 'string') {
        navigateFromWidget(route);
      }
    });
    onAndroidEvent('widget-autoplay', () => {
      void autoplayFromWidget();
    });

    try {
      const rawPending = (window as any).AlgerAndroid?.consumePendingWidgetAction?.();
      if (rawPending) {
        const pending = JSON.parse(rawPending);
        if (pending?.route) {
          navigateFromWidget(pending.route);
        }
        if (pending?.autoplay) {
          void autoplayFromWidget();
        }
      }
    } catch {
      // ignore
    }
  }
});
</script>

<style lang="scss" scoped>
.app-container {
  user-select: none;
}

.mobile {
  .text-base {
    font-size: 14px !important;
  }
}

.html:has(.mobile) {
  font-size: 14px;
}
</style>
