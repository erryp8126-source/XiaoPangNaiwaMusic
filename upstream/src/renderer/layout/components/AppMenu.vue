<template>
  <div>
    <!-- 移动端：奶娃悬浮磨砂玻璃胶囊底栏（沉浸黑胶首页自动切深色透明态） -->
    <nav
      v-if="isMobile"
      class="mobile-dock"
      :class="{
        'is-immersive-dark': isImmersiveHomeActive,
        'is-dragging': dragPosition !== null,
        'is-reduced-motion': settingsStore.effectiveReducedMotion
      }"
      :style="{ '--dock-count': menuCount }"
      aria-label="主导航"
      @pointerdown="startDockDrag"
      @pointermove="moveDockDrag"
      @pointerup="finishDockDrag"
      @pointercancel="cancelDockDrag"
      @lostpointercapture.self="cancelDockDrag"
    >
      <span
        v-if="visualIndex >= 0"
        class="dock-active-pill"
        :style="{ '--dock-position': dragPosition ?? visualIndex }"
        aria-hidden="true"
      />
      <router-link
        v-for="(item, index) in menus"
        :key="item.path"
        :to="item.path"
        class="dock-item"
        draggable="false"
        :class="{ 'is-active': visualIndex === index }"
        @click.capture="handleDockLink($event, item.path)"
      >
        <div class="dock-pill">
          <i class="dock-icon" :class="getMobileIcon(item.path, visualIndex === index)" aria-hidden="true"></i>
          <span class="dock-label">{{ getMobileLabel(item) }}</span>
        </div>
      </router-link>
    </nav>

    <nav v-else-if="isElectron" class="desktop-nav" :class="{ compact: !isExpanded }" aria-label="主导航">
      <button
        type="button"
        class="desktop-brand"
        :title="isExpanded ? '收起侧栏' : '展开侧栏'"
        :aria-expanded="isExpanded"
        @click="toggleMenu"
      >
        <img :src="icon" alt="" class="h-8 w-8 rounded-xl" />
        <span v-if="isExpanded" class="font-semibold whitespace-nowrap">小庞奶娃音乐</span>
        <i :class="isExpanded ? 'ri-side-bar-line' : 'ri-menu-unfold-line'"></i>
      </button>
      <div class="desktop-links">
        <router-link
          v-for="item in menus"
          :key="item.path"
          :to="item.path"
          class="desktop-link"
          :class="{
            'section-start': item.path === '/library' || item.path === '/user',
            'selected': route.path === item.path || (route.path === '/search-result' && item.path === '/search')
          }"
          :title="formatMenuTitle(item.meta.title)"
        >
          <i :class="[item.meta.icon, { iconfont: item.meta.icon.startsWith('icon-') }]" aria-hidden="true"></i>
          <span v-if="isExpanded" class="truncate">{{ formatMenuTitle(item.meta.title) }}</span>
        </router-link>
      </div>
    </nav>

    <!-- 网页与平板侧边菜单 -->
    <div v-else class="app-menu" :class="{ 'app-menu-expanded': settingsStore.setData.isMenuExpanded }">
      <div class="app-menu-header">
        <div class="app-menu-logo" @click="toggleMenu">
          <img :src="icon" class="w-9 h-9 rounded-xl shadow-sm" alt="logo" />
        </div>
      </div>
      <div class="app-menu-list">
        <div v-for="(item, index) in menus" :key="item.path" class="app-menu-item">
          <n-tooltip
            :delay="200"
            :disabled="settingsStore.setData.isMenuExpanded || isMobile"
            placement="bottom"
          >
            <template #trigger>
              <router-link class="app-menu-item-link" :to="item.path">
                <i
                  class="iconfont app-menu-item-icon"
                  :style="iconStyle(index)"
                  :class="item.meta.icon"
                ></i>
                <span
                  v-if="settingsStore.setData.isMenuExpanded"
                  class="app-menu-item-text ml-3 whitespace-nowrap"
                  :class="isChecked(index) ? 'text-primary font-semibold' : ''"
                  >{{ formatMenuTitle(item.meta?.title) }}</span
                >
              </router-link>
            </template>
            <div v-if="!settingsStore.setData.isMenuExpanded">{{ formatMenuTitle(item.meta?.title) }}</div>
          </n-tooltip>
        </div>
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import type { Ref } from 'vue';
import { computed, inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';

import icon from '@/assets/icon.png';
import { useSettingsStore } from '@/store';
import { isElectron, isMobile } from '@/utils';
import { triggerHaptic } from '@/utils/androidBridge';

const props = defineProps({
  size: {
    type: String,
    default: '26px'
  },
  color: {
    type: String,
    default: '#94a3b8'
  },
  selectColor: {
    type: String,
    default: '#E89200'
  },
  menus: {
    type: Array as any,
    default: () => []
  }
});

const route = useRoute();
const router = useRouter();
const settingsStore = useSettingsStore();
const isExpanded = computed(() => settingsStore.setData.isMenuExpanded);
const isImmersiveHomeActive = inject<Ref<boolean>>('isImmersiveHomeActive', ref(false));

const handleMobileDockClick = (menuPath: string) => {
  // 在沉浸黑胶首页点击底部「发现」Tab，直接切回经典发现浏览页
  if (menuPath === '/' && isImmersiveHomeActive.value) {
    settingsStore.setHomeDisplayMode('classic');
  }
};

const menuCount = computed(() => Math.max(1, props.menus.length));
const activeIndex = computed(() =>
  props.menus.findIndex((item: { path: string }) => item.path === route.path)
);
const dragPosition = ref<number | null>(null);
const pendingDockPath = ref<string | null>(null);
const visualIndex = computed(() => dragPosition.value === null
  ? props.menus.findIndex((item: { path: string }) => item.path === (pendingDockPath.value ?? route.path))
  : Math.round(dragPosition.value));

let gesture: { id: number; x: number; y: number; firstCenter: number; width: number; index: number } | null = null;
let suppressPointerClick = false;

const startDockDrag = (event: PointerEvent) => {
  if (!event.isPrimary || event.button !== 0) return;
  suppressPointerClick = false;
  const firstItem = (event.currentTarget as HTMLElement).querySelector('.dock-item');
  const bounds = firstItem?.getBoundingClientRect();
  if (!bounds?.width) return;
  gesture = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    firstCenter: bounds.left + bounds.width / 2,
    width: bounds.width,
    index: activeIndex.value
  };
};

const moveDockDrag = (event: PointerEvent) => {
  if (!gesture || event.pointerId !== gesture.id) return;
  if (dragPosition.value === null) {
    const dx = Math.abs(event.clientX - gesture.x);
    const dy = Math.abs(event.clientY - gesture.y);
    if (dy > 6 && dy > dx) {
      gesture = null;
      return;
    }
    if (dx <= 6) return;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      /* Ignore WebView pointer release race */
    }
    suppressPointerClick = true;
  }
  const position = (event.clientX - gesture.firstCenter) / gesture.width;
  dragPosition.value = Math.max(0, Math.min(menuCount.value - 1, position));
  if (visualIndex.value !== gesture.index) {
    gesture.index = visualIndex.value;
    triggerHaptic('selection');
  }
};

const cancelDockDrag = (event: PointerEvent) => {
  if (gesture?.id !== event.pointerId) return;
  gesture = null;
  dragPosition.value = null;
};

const finishDockDrag = (event: PointerEvent) => {
  if (gesture?.id !== event.pointerId) return;
  if (dragPosition.value !== null) {
    moveDockDrag(event);
    const target = props.menus[visualIndex.value]?.path;
    if (target) {
      handleMobileDockClick(target);
      pendingDockPath.value = target;
      void router.push(target).finally(() => {
        if (pendingDockPath.value === target) pendingDockPath.value = null;
      });
    }
  }
  cancelDockDrag(event);
};

const handleDockLink = (event: MouseEvent, menuPath: string) => {
  if (suppressPointerClick && event.detail !== 0) {
    event.preventDefault();
    return;
  }
  handleMobileDockClick(menuPath);
};

const { t, te } = useI18n();

const formatMenuTitle = (title?: string) => {
  if (!title) return '';
  return te(title) ? t(title) : title;
};

const isChecked = (index: number) => {
  return activeIndex.value === index;
};

const iconStyle = (index: number) => {
  return {
    fontSize: props.size,
    color: isChecked(index) ? props.selectColor : props.color
  };
};

// 移动端精致双态图标映射
const MOBILE_ICON_MAP: Record<string, { normal: string; active: string; shortLabel?: string }> = {
  '/': { normal: 'ri-compass-3-line', active: 'ri-compass-3-fill', shortLabel: '发现' },
  '/list': { normal: 'ri-play-list-2-line', active: 'ri-play-list-2-fill', shortLabel: '歌单' },
  '/toplist': { normal: 'ri-trophy-line', active: 'ri-trophy-fill', shortLabel: '排行' },
  '/library': { normal: 'ri-music-2-line', active: 'ri-music-2-fill', shortLabel: '我的' },
  '/history': { normal: 'ri-heart-3-line', active: 'ri-heart-3-fill', shortLabel: '收藏' },
  '/user': { normal: 'ri-user-smile-line', active: 'ri-user-smile-fill', shortLabel: '我的' },
  '/album': { normal: 'ri-album-line', active: 'ri-album-fill', shortLabel: '新碟' }
};

const getMobileIcon = (menuPath: string, active: boolean) => {
  const entry = MOBILE_ICON_MAP[menuPath];
  if (entry) {
    return active ? entry.active : entry.normal;
  }
  return active ? 'ri-disc-fill' : 'ri-disc-line';
};

const getMobileLabel = (item: any) => {
  const entry = MOBILE_ICON_MAP[item.path];
  if (entry?.shortLabel) return entry.shortLabel;
  return t(item.meta?.title || '');
};

const toggleMenu = () => {
  settingsStore.setSetData({
    isMenuExpanded: !settingsStore.setData.isMenuExpanded
  });
};
</script>

<style lang="scss" scoped>
.mobile-dock {
  --dock-edge: 5px;
  --dock-text: #505258;
  --dock-active: #15161a;
  position: relative;
  display: flex;
  isolation: isolate;
  width: 100%;
  height: var(--mobile-dock-height, 54px);
  padding: var(--dock-edge);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.57);
  backdrop-filter: blur(24px) saturate(180%);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8),
    inset 0 0 0 1px rgba(21, 22, 26, 0.09), 0 7px 25px rgba(21, 22, 26, 0.13);
  touch-action: pan-y;
  user-select: none;
}

html.dark .mobile-dock,
.mobile-dock.is-immersive-dark {
  --dock-text: #c4c4ca;
  --dock-active: #fff;
  background: rgba(24, 24, 29, 0.69);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16),
    inset 0 0 0 1px rgba(255, 255, 255, 0.07), 0 8px 26px rgba(0, 0, 0, 0.35);
}

.dock-active-pill {
  position: absolute;
  z-index: -1;
  inset: var(--dock-edge) auto var(--dock-edge) var(--dock-edge);
  width: calc((100% - 2 * var(--dock-edge)) / var(--dock-count));
  border-radius: 999px;
  pointer-events: none;
  background: linear-gradient(155deg, rgba(255, 255, 255, 0.64), rgba(236, 239, 244, 0.24));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85),
    inset 0 0 0 1px rgba(45, 47, 55, 0.13), 0 2px 8px rgba(30, 32, 40, 0.13);
  transform: translate3d(calc(var(--dock-position) * 100%), 0, 0);
  transition: transform 340ms cubic-bezier(0.34, 1.38, 0.64, 1);
}

html.dark .dock-active-pill,
.is-immersive-dark .dock-active-pill {
  background: linear-gradient(155deg, rgba(244, 246, 251, 0.25), rgba(244, 246, 251, 0.08));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.30),
    inset 0 0 0 1px rgba(255, 255, 255, 0.11), 0 2px 8px rgba(0, 0, 0, 0.24);
}

.dock-item {
  flex: 1 1 0;
  min-width: 0;
  display: grid;
  place-items: center;
  color: var(--dock-text);
  border-radius: 999px;
  -webkit-tap-highlight-color: transparent;

  &.is-active { color: var(--dock-active); }
  &:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
}

.dock-pill {
  display: grid;
  justify-items: center;
  gap: 3px;
}

.dock-icon {
  font-size: 20px;
  line-height: 1;
  transition: transform 280ms cubic-bezier(0.34, 1.38, 0.64, 1);
}

.is-active .dock-icon { transform: translateY(-1px) scale(1.07); }
.dock-label { font-size: 11px; line-height: 1; font-weight: 600; white-space: nowrap; }

.is-dragging .dock-active-pill {
  transform: translate3d(calc(var(--dock-position) * 100%), 0, 0) scale(1.06);
  transition: none;
}

.is-reduced-motion {
  .dock-active-pill { transition: transform 150ms linear; }
  &.is-dragging .dock-active-pill { transition: none; }
  .dock-active-pill, &.is-dragging .dock-active-pill {
    transform: translate3d(calc(var(--dock-position) * 100%), 0, 0);
  }
  .dock-icon { transform: none; transition: none; }
}

/* ===== 桌面侧边栏样式 ===== */
.desktop-nav {
  @apply flex flex-col h-full w-[184px] px-3 pb-2;
  @apply text-slate-600 dark:text-zinc-300 border-r border-slate-200/70 dark:border-white/[0.08];

  .desktop-brand {
    @apply flex items-center gap-1.5 px-1 h-14 shrink-0 text-sm text-slate-900 dark:text-zinc-100;

    i {
      @apply ml-auto text-base text-slate-500;
    }
  }

  .desktop-links {
    @apply flex-1 min-h-0 overflow-y-auto py-1;
    scrollbar-width: thin;
  }

  .desktop-link {
    @apply flex items-center gap-3 h-10 px-3 rounded-xl text-sm font-medium transition-colors;
    @apply hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-white/5 dark:hover:text-white;

    &.section-start {
      @apply mt-3;
    }

    &.selected {
      @apply bg-amber-100/70 text-amber-800 font-semibold dark:bg-amber-400/10 dark:text-amber-300;
    }

    i {
      @apply text-lg w-5 text-center;
    }
  }

  &.compact {
    @apply w-[72px] px-2;

    .desktop-brand, .desktop-link {
      @apply justify-center px-0;
    }

    .desktop-brand i {
      @apply hidden;
    }
  }
}

.app-menu {
  @apply flex flex-col items-stretch justify-start h-full pt-2 transition-all duration-300 w-[100px] px-1;
}

.app-menu-list {
  flex: 1;
  min-height: 0;
  max-height: calc(100vh - 120px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
  padding-bottom: 20px;
}

.app-menu-expanded {
  @apply w-[160px];

  .app-menu-item {
    @apply hover:bg-amber-50 dark:hover:bg-[#1C1C22] rounded-xl mr-3;
  }
}

.app-menu-item-link,
.app-menu-header {
  @apply flex items-center w-full overflow-hidden ml-2 px-5;
}

.app-menu-header {
  @apply h-12 min-h-[48px] flex-shrink-0 mb-4 ml-1;
}

.app-menu-logo {
  @apply w-9 h-9 flex-shrink-0 flex items-center justify-center cursor-pointer;
}

.app-menu-item-link {
  @apply mb-5 mt-5;
}

.app-menu-item:first-child .app-menu-item-link {
  margin-top: 0;
}

.app-menu-item-icon {
  @apply transition-all duration-200 text-slate-400 dark:text-slate-400;

  &:hover {
    color: #e89200 !important;
    transform: scale(1.06);
  }
}
</style>
