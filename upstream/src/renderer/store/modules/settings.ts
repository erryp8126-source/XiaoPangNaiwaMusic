import { cloneDeep, isArray, mergeWith } from 'lodash';
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';

import setDataDefault from '@/../main/set.json';
import { applyBuiltinMusicSourceDefaults } from '@/services/builtinLxSources';
import { isElectron } from '@/utils';
import { isAndroid } from '@/utils/androidBridge';
import {
  getEffectiveLaunchAutoPlayMode,
  getEffectiveLaunchHomeMode,
  type LaunchHomeMode
} from '@/utils/launchPolicy';
import { createPreferencesTimestampTracker } from '@/utils/syncPreferences';
import {
  applyTheme,
  getCurrentTheme,
  getSystemTheme,
  ThemeType,
  watchSystemTheme
} from '@/utils/theme';

import { type AppUpdateState,createDefaultAppUpdateState } from '../../../shared/appUpdate';

export const useSettingsStore = defineStore('settings', () => {
  const theme = ref<ThemeType>(getCurrentTheme());
  const isMobile = ref(false);
  const isMiniMode = ref(false);
  const showUpdateModal = ref(false);
  const appUpdateState = ref<AppUpdateState>(createDefaultAppUpdateState());
  const showArtistDrawer = ref(false);
  const currentArtistId = ref<number | null>(null);
  const systemFonts = ref<{ label: string; value: string }[]>([
    { label: '系统默认', value: 'system-ui' }
  ]);
  const showDownloadDrawer = ref(false);

  // 系统主题监听器清理函数
  let systemThemeCleanup: (() => void) | null = null;

  const prefTimestampTracker = createPreferencesTimestampTracker();
  const preferencesUpdatedAt = ref<number>(prefTimestampTracker.getUpdatedAt());

  // 先声明 setData ref 但不初始化
  const setData = ref<any>({});

  // 先定义 setSetData 函数
  const setSetData = (
    data: any,
    options?: { source?: 'user' | 'init' | 'remote'; remoteUpdatedAt?: number }
  ) => {
    const prevData = setData.value;
    // 合并现有设置和新设置
    const mergedData = {
      ...prevData,
      ...data
    };

    if (isElectron) {
      window.electron.ipcRenderer.send('set-store-value', 'set', cloneDeep(mergedData));
    } else {
      localStorage.setItem('appSettings', JSON.stringify(cloneDeep(mergedData)));
    }
    setData.value = cloneDeep(mergedData);
    preferencesUpdatedAt.value = prefTimestampTracker.applyUpdate({
      prevData,
      nextData: mergedData,
      source: options?.source || 'user',
      remoteUpdatedAt: options?.remoteUpdatedAt
    });
  };

  const applySyncedPreferences = (
    nextPrefs: Record<string, any>,
    remoteUpdatedAt: number
  ) => {
    const safePrefs = nextPrefs && typeof nextPrefs === 'object' ? { ...nextPrefs } : {};
    // AMLL 逐字歌词优选为本机隐私开关，禁止通过云同步意外开启
    delete safePrefs.enableAmllLyrics;
    setSetData(safePrefs, {
      source: 'remote',
      remoteUpdatedAt
    });
  };

  // 初始化时先从存储中读取设置
  const getInitialSettings = () => {
    // 从存储中获取保存的设置
    const savedSettings = isElectron
      ? window.electron.ipcRenderer.sendSync('get-store-value', 'set')
      : JSON.parse(localStorage.getItem('appSettings') || '{}');

    // 自定义合并策略：如果是数组，直接使用源数组（覆盖默认值）
    const customizer = (_objValue: any, srcValue: any) => {
      if (isArray(srcValue)) {
        return srcValue;
      }
      return undefined;
    };

    // 合并默认设置和保存的设置，并按需预装内置落雪音源与默认 pyncmd
    const mergedSettings = applyBuiltinMusicSourceDefaults(
      mergeWith({}, setDataDefault, savedSettings, customizer)
    );

    // 规范化启动首页模式与“打开即自动播放”策略（原生端默认沉浸黑胶 + 始终自动播放）
    mergedSettings.launchHomeMode = getEffectiveLaunchHomeMode(mergedSettings);
    mergedSettings.launchAutoPlayMode = getEffectiveLaunchAutoPlayMode(mergedSettings, isAndroid());
    mergedSettings.autoPlay = mergedSettings.launchAutoPlayMode !== 'off';

    // 更新设置并返回（初始化写入绝不触发云同步设置时间戳推进）
    setSetData(mergedSettings, { source: 'init' });
    return mergedSettings;
  };

  // 初始化 setData
  setData.value = getInitialSettings();

  // 当前会话首页视图模式（默认遵循 launchHomeMode；支持一键在「心动」与「发现」之间切换）
  const homeDisplayMode = ref<LaunchHomeMode>(getEffectiveLaunchHomeMode(setData.value));

  const setHomeDisplayMode = (mode: LaunchHomeMode) => {
    homeDisplayMode.value = mode === 'classic' ? 'classic' : 'immersive';
  };

  watch(
    () => setData.value?.launchHomeMode,
    (nextMode) => {
      if (nextMode === 'immersive' || nextMode === 'classic') {
        homeDisplayMode.value = nextMode;
      }
    }
  );

  /**
   * 保存导入的自定义API插件
   * @param plugin 包含name和content的对象
   */
  const setCustomApiPlugin = (plugin: { name: string; content: string }) => {
    setSetData({
      customApiPlugin: plugin.content,
      customApiPluginName: plugin.name
    });
  };

  const toggleTheme = () => {
    if (setData.value.autoTheme) {
      // 如果是自动模式，切换到手动模式并设置相反的主题
      const newTheme = theme.value === 'dark' ? 'light' : 'dark';
      setSetData({
        autoTheme: false,
        manualTheme: newTheme
      });
      theme.value = newTheme;
      applyTheme(newTheme);
      // 停止监听系统主题
      if (systemThemeCleanup) {
        systemThemeCleanup();
        systemThemeCleanup = null;
      }
    } else {
      // 手动模式下正常切换
      const newTheme = theme.value === 'dark' ? 'light' : 'dark';
      theme.value = newTheme;
      setSetData({ manualTheme: newTheme });
      applyTheme(newTheme);
    }
  };

  const setAutoTheme = (auto: boolean) => {
    setSetData({ autoTheme: auto });

    if (auto) {
      // 启用自动模式
      const systemTheme = getSystemTheme();
      theme.value = systemTheme;
      applyTheme(systemTheme);

      // 开始监听系统主题变化
      systemThemeCleanup = watchSystemTheme((newTheme) => {
        if (setData.value.autoTheme) {
          theme.value = newTheme;
          applyTheme(newTheme);
        }
      });
    } else {
      // 切换到手动模式
      const manualTheme = setData.value.manualTheme || 'light';
      theme.value = manualTheme;
      applyTheme(manualTheme);

      // 停止监听系统主题
      if (systemThemeCleanup) {
        systemThemeCleanup();
        systemThemeCleanup = null;
      }
    }
  };

  const setMiniMode = (value: boolean) => {
    isMiniMode.value = value;
  };

  const setShowUpdateModal = (value: boolean) => {
    showUpdateModal.value = value;
  };

  const setAppUpdateState = (value: AppUpdateState) => {
    appUpdateState.value = value;
  };

  const setShowArtistDrawer = (show: boolean) => {
    showArtistDrawer.value = show;
    if (!show) {
      currentArtistId.value = null;
    }
  };

  const setCurrentArtistId = (id: number) => {
    currentArtistId.value = id;
  };

  const setSystemFonts = (fonts: string[]) => {
    systemFonts.value = [
      { label: '系统默认', value: 'system-ui' },
      ...fonts.map((font) => ({
        label: font,
        value: font
      }))
    ];
  };

  const setShowDownloadDrawer = (show: boolean) => {
    showDownloadDrawer.value = show;
  };

  const setLanguage = (language: string) => {
    setSetData({ language });
    if (isElectron) {
      window.electron.ipcRenderer.send('change-language', language);
    }
  };

  const initializeSettings = () => {
    // const savedSettings = getInitialSettings();
    // setData.value = savedSettings;
  };

  const initializeTheme = () => {
    // 根据设置初始化主题
    if (setData.value.autoTheme) {
      setAutoTheme(true);
    } else {
      const manualTheme = setData.value.manualTheme || getCurrentTheme();
      theme.value = manualTheme;
      applyTheme(manualTheme);
    }
  };

  const initializeSystemFonts = async () => {
    if (!isElectron) return;
    if (systemFonts.value.length > 1) return;

    try {
      const fonts = await window.api.invoke('get-system-fonts');
      setSystemFonts(fonts);
    } catch (error) {
      console.error('获取系统字体失败:', error);
    }
  };

  // 计算移动端状态的函数
  const calculateMobileStatus = () => {
    // 迷你播放器的窄窗口仍由 Electron 管理，不能触发手机布局及导航切换。
    if (isElectron) return false;
    const userAgentFlag = navigator.userAgent.match(
      /(phone|pad|pod|iPhone|iPod|ios|iPad|Android|Mobile|BlackBerry|IEMobile|MQQBrowser|JUC|Fennec|wOSBrowser|BrowserNG|WebOS|Symbian|Windows Phone)/i
    );
    const isMobileWidth = window.innerWidth < 500;
    const isMobileDevice = !!userAgentFlag || isMobileWidth;
    const tabletMode = setData.value?.tabletMode;

    return isMobileDevice && !tabletMode;
  };

  // 更新移动端状态和DOM类（menuStore.menus 会响应 isMobile 自动过滤，避免覆盖 /library 等扩展菜单）
  const updateMobileStatus = () => {
    const shouldUseMobileStyle = calculateMobileStatus();

    // 更新DOM类
    if (shouldUseMobileStyle) {
      document.documentElement.classList.add('mobile');
      document.documentElement.classList.remove('pc');
    } else {
      document.documentElement.classList.add('pc');
      document.documentElement.classList.remove('mobile');
    }

    isMobile.value = shouldUseMobileStyle;
  };

  // 省电模式与系统减少动态效果感知
  const reducedMotionMediaQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  const systemPrefersReducedMotion = ref<boolean>(Boolean(reducedMotionMediaQuery?.matches));
  if (reducedMotionMediaQuery) {
    const onReducedMotionChange = (e: MediaQueryListEvent) => {
      systemPrefersReducedMotion.value = e.matches;
    };
    if (typeof reducedMotionMediaQuery.addEventListener === 'function') {
      reducedMotionMediaQuery.addEventListener('change', onReducedMotionChange);
    } else if (typeof (reducedMotionMediaQuery as any).addListener === 'function') {
      (reducedMotionMediaQuery as any).addListener(onReducedMotionChange);
    }
  }

  const isPowerSavingMode = computed(() => Boolean(setData.value?.powerSavingMode));
  const effectiveReducedMotion = computed(
    () => isPowerSavingMode.value || systemPrefersReducedMotion.value
  );
  const effectiveDynamicBackground = computed(
    () => setData.value?.enableDynamicBackground !== false && !effectiveReducedMotion.value
  );

  watch(
    [effectiveReducedMotion, isPowerSavingMode],
    ([reduced, powerSaving]) => {
      if (typeof document === 'undefined') return;
      document.documentElement.classList.toggle('reduced-motion', Boolean(reduced));
      document.documentElement.classList.toggle('power-saving', Boolean(powerSaving));
    },
    { immediate: true }
  );

  // 监听平板模式变化
  watch(
    () => setData.value?.tabletMode,
    () => {
      updateMobileStatus();
    },
    { immediate: true }
  );

  // 实时同步切歌淡入淡出与跨音源音量平滑配置到播放引擎
  watch(
    () => [
      setData.value?.crossfadeEnabled,
      setData.value?.crossfadeDurationSec,
      setData.value?.volumeNormalizationEnabled
    ],
    ([crossfadeEnabled, crossfadeDurationSec, volumeNormalizationEnabled]) => {
      import('@/services/audioService')
        .then(({ audioService }) => {
          audioService.setAudioEnhancement({
            crossfadeEnabled: Boolean(crossfadeEnabled),
            crossfadeDurationSec: Number(crossfadeDurationSec) || 1.5,
            volumeNormalizationEnabled: Boolean(volumeNormalizationEnabled)
          });
        })
        .catch(() => {});
    },
    { immediate: true }
  );

  // 监听窗口大小变化
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', updateMobileStatus);
  }

  return {
    setData,
    theme,
    isMobile,
    isMiniMode,
    showUpdateModal,
    appUpdateState,
    showArtistDrawer,
    currentArtistId,
    systemFonts,
    showDownloadDrawer,
    homeDisplayMode,
    isPowerSavingMode,
    systemPrefersReducedMotion,
    effectiveReducedMotion,
    effectiveDynamicBackground,
    preferencesUpdatedAt,
    setSetData,
    applySyncedPreferences,
    setHomeDisplayMode,
    toggleTheme,
    setAutoTheme,
    setMiniMode,
    setShowUpdateModal,
    setAppUpdateState,
    setShowArtistDrawer,
    setCurrentArtistId,
    setSystemFonts,
    setShowDownloadDrawer,
    setLanguage,
    initializeSettings,
    initializeTheme,
    initializeSystemFonts,
    setCustomApiPlugin
  };
});
