import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import homeRouter from '@/router/home';
import otherRouter from '@/router/other';
import { useSettingsStore } from '@/store/modules/settings';
import { isElectron } from '@/utils';

const mobileMenuPaths = new Set(['/', '/list', '/toplist', '/library']);

function buildInitialMenus() {
  if (isElectron) {
    const desktopRoutes = [...homeRouter, ...otherRouter];
    const paths = [
      '/', '/search', '/list', '/album', '/toplist', '/mv', '/podcast',
      '/library', '/history', '/local-music', '/downloads', '/listening-stats',
      '/user', '/set'
    ];
    return paths.flatMap((path) => desktopRoutes.filter((route) => route.path === path));
  }
  const libraryRoute = otherRouter.find((item) => item.path === '/library');
  if (!libraryRoute) return homeRouter;

  // Insert unified "我的音乐" (/library) right before /user (or /set) so it appears
  // cleanly in both desktop sidebar and the 4-tab mobile bottom dock.
  const userIdx = homeRouter.findIndex((item) => item.path === '/user');
  if (userIdx === -1) return [...homeRouter, libraryRoute];
  return [
    ...homeRouter.slice(0, userIdx),
    libraryRoute,
    ...homeRouter.slice(userIdx)
  ];
}

export const useMenuStore = defineStore('menu', () => {
  const allMenus = ref(buildInitialMenus());
  const settingsStore = useSettingsStore();

  const menus = computed(() => {
    return allMenus.value.filter((item) => {
      if ('electronOnly' in item.meta && item.meta.electronOnly && !isElectron) {
        return false;
      }
      if ('hideInSidebar' in item.meta && item.meta.hideInSidebar && !isElectron) {
        return false;
      }
      if (settingsStore.isMobile) {
        return mobileMenuPaths.has(item.path);
      }
      return true;
    });
  });

  const setMenus = (newMenus: any[]) => {
    allMenus.value = newMenus;
  };

  return {
    menus,
    setMenus
  };
});
