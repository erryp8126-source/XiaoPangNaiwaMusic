import { useDialog } from 'naive-ui';
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';

import { useSettingsStore } from '@/store/modules/settings';
import { isElectron } from '@/utils';
import { manualRemoteRelease } from '@/utils/remoteRelease';
import { checkUpdate, type UpdateResult } from '@/utils/update';

import config from '../../../package.json';
import { APP_UPDATE_STATUS, hasAvailableAppUpdate } from '../../shared/appUpdate';

const checking = ref(false);
const updateCheckUnavailable = ref(false);
const updateCheckMessage = ref('');
const latestCheckedAt = ref<number | null>(null);
const webUpdateInfo = ref<UpdateResult>({
  hasUpdate: false,
  latestVersion: '',
  currentVersion: config.version,
  releaseInfo: null
});

export function useSettingsUpdateCheck() {
  const { t } = useI18n();
  const dialog = useDialog();
  const settingsStore = useSettingsStore();

  const showLatestVersion = (version: string) => {
    latestCheckedAt.value = Date.now();
    dialog.info({
      title: t('settings.about.latest'),
      content: `v${version}`,
      positiveText: t('common.confirm')
    });
  };

  const checkForUpdates = async (isClick = false) => {
    if (checking.value) return;
    checking.value = true;
    if (isClick) {
      updateCheckUnavailable.value = false;
      updateCheckMessage.value = '';
      latestCheckedAt.value = null;
    }
    try {
      if (isElectron) {
        const result = await window.api.checkAppUpdate(isClick);
        settingsStore.setAppUpdateState(result);

        if (hasAvailableAppUpdate(result)) {
          if (isClick) {
            settingsStore.setShowUpdateModal(true);
          }
        } else if (result.status === APP_UPDATE_STATUS.notAvailable && isClick) {
          showLatestVersion(result.currentVersion || config.version);
        } else if (result.status === APP_UPDATE_STATUS.error && isClick) {
          updateCheckMessage.value = result.errorMessage || '';
          updateCheckUnavailable.value = true;
        }

        return;
      }

      const result = await checkUpdate(config.version);
      if (!result) {
        if (isClick) updateCheckUnavailable.value = true;
        return;
      }
      webUpdateInfo.value = result;
      if (result.hasUpdate && isClick && result.remoteRelease) {
        manualRemoteRelease.value = result.remoteRelease;
      } else if (!result.hasUpdate && isClick) {
        showLatestVersion(result.currentVersion);
      }
    } catch (error) {
      console.error('检查更新失败:', error);
      if (isClick) updateCheckUnavailable.value = true;
    } finally {
      checking.value = false;
    }
  };

  return { checking, webUpdateInfo, checkForUpdates, updateCheckUnavailable, updateCheckMessage, latestCheckedAt };
}
